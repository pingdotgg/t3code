import {
  type GitCommandError,
  type ModelSelection,
  type ProjectId,
  type ServerSettings,
  T3_PROJECT_FILE_NAME,
  type ThreadEnvMode,
} from "@t3tools/contracts";
import { flattenTemporaryWorktreeBranchName, WORKTREE_BRANCH_PREFIX } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import * as ClaudeDraftPrewarmer from "../orchestration-v2/Adapters/ClaudeDraftPrewarmer.ts";
import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

/** Delay before replenishing the 0 MB disk standby worktree after a claim clears. */
const STANDBY_REPLENISH_DELAY_MS = 1_000;
const STANDBY_REPLENISH_POLL_MS = 150;
const STANDBY_POST_CLAIM_BOOKKEEPING_DELAY_MS = 1_500;
const STANDBY_PENDING_CLAIM_TTL_MS = 5_000;
const STANDBY_COLD_CLAIM_COOLDOWN_MS = 400;
const STANDBY_DRAFT_WARM_DEFER_MS = 180;
const STANDBY_WARM_TIMEOUT_MS = 60_000;
const STANDBY_CLAIM_JOIN_TIMEOUT_MS = 5_000;
const STANDBY_SHUTDOWN_REMOVE_TIMEOUT_MS = 2_000;
const FRESH_CLAIMED_WORKTREE_TTL_MS = 10_000;
const MAX_FRESH_CLAIMED_WORKTREES = 32;
const MAX_TRACKED_WORKTREE_PROJECTS = 128;
const MAX_PACKED_REFS_CACHE_ENTRIES = 64;
const HEX_SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const UNSAFE_FAST_REF_PATTERN = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\//;
const REMOTE_SECTION_PATTERN = /^\s*\[remote\s+"[^"]+"\]/m;

const branchBaseConfigKey = (branch: string) => `branch.${branch}.t3-merge-base`;

export interface StandbyWorktreeEntry {
  readonly path: string;
  readonly realPath: string;
  readonly repoRoot: string;
  readonly worktreesDirectory: string;
  readonly headSha: string;
  readonly precreatedBranch: string | null;
  readonly precreatedBaseBranch: string | null;
  readonly precreatedBaseRef: string | null;
  readonly headPath: string | null;
  readonly hasPrimaryRemote: boolean;
  readonly createdAtMs: number;
}

export interface FreshClaimedWorktreeMetadata {
  readonly path: string;
  readonly realPath: string;
  readonly refName: string;
  readonly baseRefName: string | null;
  readonly headPath: string | null;
  readonly hasPrimaryRemote: boolean;
  readonly claimedAtMs: number;
}

export interface ClaimedStandbyWorktree {
  readonly worktree: {
    readonly path: string;
    readonly realPath: string;
    readonly refName: string;
  };
  readonly headSha: string;
}

export interface DraftWarmHintInput {
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly defaultThreadEnvMode: ThreadEnvMode | null;
  readonly defaultModelSelection: ModelSelection | null;
  readonly hasSetupScript: boolean;
  readonly settings: ServerSettings;
}

export interface ClaimStandbyWorktreeInput {
  readonly repoRoot: string;
  readonly startRef: string;
  readonly branch: string;
  readonly baseRefName: string;
  readonly worktreesDirectory: string;
  readonly canReusePrecreatedBranch?: boolean | undefined;
  readonly flattenBranchOnConflict?: "replace-slashes" | "flatten-temp" | undefined;
  readonly onWorktreeClaimed?: (worktreePath: string, refName?: string) => Effect.Effect<void>;
}

export interface StandbyWorktreePoolDeps {
  readonly worktreesDir: string;
  readonly homeDirectory: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly scope: Scope.Scope;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E, never>) => Fiber.Fiber<A, E>;
  readonly readWorktreeSparsePatterns: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolveBranchBase: (
    cwd: string,
    baseRefName: string,
  ) => Effect.Effect<
    { readonly branchName: string; readonly baseRef: string } | null,
    GitCommandError
  >;
  readonly writeConfigValue: (input: {
    readonly cwd: string;
    readonly key: string;
    readonly value: string;
  }) => Effect.Effect<void, GitCommandError>;
  readonly executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: {
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number | null;
      readonly writesSharedConfig?: boolean;
    },
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly executeBackgroundGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: {
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number | null;
      readonly writesSharedConfig?: boolean;
    },
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly removeWorktree: (input: {
    readonly cwd: string;
    readonly path: string;
    readonly force?: boolean;
  }) => Effect.Effect<void, GitCommandError>;
  readonly refreshWorktreeIndexAsync: (worktreePath: string) => Effect.Effect<void>;
}

export interface StandbyWorktreePoolHandle {
  readonly ensureWarm: (input: {
    readonly repoRoot: string;
    readonly worktreesDirectory: string;
  }) => Effect.Effect<StandbyWorktreeEntry | null>;
  readonly hasReadyOrWarming: (input: {
    readonly repoRoot: string;
    readonly worktreesDirectory: string;
  }) => boolean;
  readonly hasReadyRepo: (repoRoot: string) => boolean;
  readonly matchesReadyHead: (input: {
    readonly repoRoot: string;
    readonly refName: string;
  }) => Effect.Effect<boolean>;
  readonly isClaimInFlight: (repoRoot: string) => boolean;
  readonly claim: (
    input: ClaimStandbyWorktreeInput,
  ) => Effect.Effect<ClaimedStandbyWorktree | null>;
  readonly scheduleReplenish: (input: {
    readonly projectId: ProjectId;
    readonly repoRoot: string;
    readonly worktreesDirectory: string;
  }) => void;
  readonly noteProjectUsesWorktrees: (projectId: ProjectId) => void;
  readonly triggerDraftWarm: (input: DraftWarmHintInput) => void;
  readonly disposeAll: Effect.Effect<void>;
}

interface WarmingStandby {
  readonly deferred: Deferred.Deferred<StandbyWorktreeEntry | null>;
  fiber: Fiber.Fiber<void> | null;
  readonly repoRoot: string;
  readonly worktreesDirectory: string;
  standbyPath: string | null;
  precreatedBranch: string | null;
}

function isSafeFastRefName(refName: string): boolean {
  return (
    refName.length > 0 &&
    !refName.startsWith("-") &&
    !refName.startsWith("/") &&
    !refName.endsWith("/") &&
    !refName.endsWith(".lock") &&
    !UNSAFE_FAST_REF_PATTERN.test(refName)
  );
}

function normalizeRepoKey(path: Path.Path, repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  return resolved.length > 1 ? resolved.replace(/[/\\]+$/, "") : resolved;
}

function normalizeFreshClaimPathKey(cwd: string): string {
  return cwd.length > 1 ? cwd.replace(/[/\\]+$/, "") : cwd;
}

const freshClaimedWorktrees = new Map<string, FreshClaimedWorktreeMetadata>();

function recordFreshClaimedWorktreeMetadata(entry: FreshClaimedWorktreeMetadata): void {
  const pathKey = normalizeFreshClaimPathKey(entry.path);
  const realKey = normalizeFreshClaimPathKey(entry.realPath);
  freshClaimedWorktrees.delete(pathKey);
  freshClaimedWorktrees.set(pathKey, entry);
  if (realKey !== pathKey) {
    freshClaimedWorktrees.delete(realKey);
    freshClaimedWorktrees.set(realKey, entry);
  }
  while (freshClaimedWorktrees.size > MAX_FRESH_CLAIMED_WORKTREES) {
    const oldest = freshClaimedWorktrees.keys().next().value;
    if (oldest === undefined) break;
    freshClaimedWorktrees.delete(oldest);
  }
}

export function getFreshClaimedWorktreeMetadata(cwd: string): FreshClaimedWorktreeMetadata | null {
  const key = normalizeFreshClaimPathKey(cwd);
  const entry = freshClaimedWorktrees.get(key);
  if (entry === undefined) return null;
  if (performance.now() - entry.claimedAtMs > FRESH_CLAIMED_WORKTREE_TTL_MS) {
    clearFreshClaimedWorktreeMetadata(cwd);
    return null;
  }
  return entry;
}

export function clearFreshClaimedWorktreeMetadata(cwd: string): void {
  const key = normalizeFreshClaimPathKey(cwd);
  const entry = freshClaimedWorktrees.get(key);
  freshClaimedWorktrees.delete(key);
  if (entry !== undefined) {
    freshClaimedWorktrees.delete(normalizeFreshClaimPathKey(entry.path));
    freshClaimedWorktrees.delete(normalizeFreshClaimPathKey(entry.realPath));
  }
}

let activePool: StandbyWorktreePoolHandle | undefined;
let draftForgeWarmer: ((projectId: ProjectId) => void) | undefined;

export function setDraftForgeWarmer(warmer: ((projectId: ProjectId) => void) | undefined): void {
  draftForgeWarmer = warmer;
}

export const makeStandbyWorktreePool = Effect.fn("StandbyWorktreePool.make")(function* (
  deps: StandbyWorktreePoolDeps,
): Effect.fn.Return<StandbyWorktreePoolHandle, never, Scope.Scope> {
  const {
    worktreesDir,
    homeDirectory,
    fileSystem,
    path,
    random,
    scope,
    runFork,
    readWorktreeSparsePatterns,
    resolveBranchBase,
    writeConfigValue,
    executeGit,
    executeBackgroundGit,
    removeWorktree,
    refreshWorktreeIndexAsync,
  } = deps;

  const readyByRepo = new Map<string, StandbyWorktreeEntry>();
  const warmingByRepo = new Map<string, WarmingStandby>();
  const replenishTimersByRepo = new Map<string, Fiber.Fiber<void>>();
  const lastClaimByRepo = new Map<
    string,
    {
      readonly realPath: string;
      readonly claimedAtMs: number;
      readonly hadClaudeStandby: boolean;
    }
  >();
  const projectsUsingWorktrees = new Set<ProjectId>();
  const packedRefsCache = new Map<
    string,
    { readonly stamp: string; readonly refs: ReadonlyMap<string, string> }
  >();
  let disposed = false;

  const resolveGitDirectoriesFast = Effect.fnUntraced(function* (repoRoot: string) {
    const dotGit = path.join(repoRoot, ".git");
    const info = yield* fileSystem.stat(dotGit).pipe(Effect.orElseSucceed(() => null));
    if (info === null) return null;
    if (info.type === "Directory") {
      return { gitDir: dotGit, commonDir: dotGit } as const;
    }
    if (info.type !== "File") return null;
    const raw = yield* fileSystem.readFileString(dotGit).pipe(Effect.orElseSucceed(() => ""));
    const target = parseGitfileTarget(raw);
    if (target === undefined) return null;
    const gitDir = path.resolve(repoRoot, target);
    const commonRaw = yield* fileSystem
      .readFileString(path.join(gitDir, "commondir"))
      .pipe(Effect.orElseSucceed(() => ""));
    const trimmedCommon = commonRaw.trim();
    const commonDir = trimmedCommon.length > 0 ? path.resolve(gitDir, trimmedCommon) : gitDir;
    return { gitDir, commonDir } as const;
  });

  const hasPrimaryRemoteFast = Effect.fnUntraced(function* (commonDir: string) {
    const raw = yield* fileSystem
      .readFileString(path.join(commonDir, "config"))
      .pipe(Effect.orElseSucceed(() => ""));
    return REMOTE_SECTION_PATTERN.test(raw);
  });

  const readPackedRefs = Effect.fnUntraced(function* (commonDir: string) {
    const packedPath = path.join(commonDir, "packed-refs");
    const info = yield* fileSystem.stat(packedPath).pipe(Effect.orElseSucceed(() => null));
    if (info === null || info.type !== "File") {
      packedRefsCache.delete(commonDir);
      return new Map<string, string>();
    }
    const stamp = `${Option.getOrUndefined(info.mtime)?.getTime() ?? ""}:${info.size}:${Option.getOrUndefined(info.ino) ?? ""}`;
    const cached = packedRefsCache.get(commonDir);
    if (cached !== undefined && cached.stamp === stamp) {
      return cached.refs;
    }
    const raw = yield* fileSystem.readFileString(packedPath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return null;
    const refs = new Map<string, string>();
    for (const line of raw.split(/\r?\n/)) {
      if (line.length === 0 || line.startsWith("#") || line.startsWith("^")) continue;
      const spaceIndex = line.indexOf(" ");
      if (spaceIndex <= 0) continue;
      const sha = line.slice(0, spaceIndex);
      const refPath = line.slice(spaceIndex + 1).trim();
      if (HEX_SHA_PATTERN.test(sha) && refPath.length > 0) {
        refs.set(refPath, sha.toLowerCase());
      }
    }
    packedRefsCache.delete(commonDir);
    packedRefsCache.set(commonDir, { stamp, refs });
    while (packedRefsCache.size > MAX_PACKED_REFS_CACHE_ENTRIES) {
      const oldest = packedRefsCache.keys().next().value;
      if (oldest === undefined) break;
      packedRefsCache.delete(oldest);
    }
    return refs;
  });

  const readLooseOrPackedRef: (
    gitDir: string,
    commonDir: string,
    refPath: string,
    depth?: number,
  ) => Effect.Effect<string | null> = Effect.fnUntraced(function* (
    gitDir,
    commonDir,
    refPath,
    depth = 0,
  ) {
    if (depth > 5) return null;
    const fullPath = refPath === "HEAD" ? path.join(gitDir, "HEAD") : path.join(commonDir, refPath);
    const raw = yield* fileSystem.readFileString(fullPath).pipe(Effect.orElseSucceed(() => null));
    if (raw !== null) {
      const trimmed = raw.trim();
      if (trimmed.startsWith("ref:")) {
        const target = trimmed.slice(4).trim();
        if (!target.startsWith("refs/") || !isSafeFastRefName(target)) return null;
        return yield* readLooseOrPackedRef(gitDir, commonDir, target, depth + 1);
      }
      return HEX_SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
    }
    if (refPath === "HEAD") return null;
    const packed = yield* readPackedRefs(commonDir);
    if (packed === null) return null;
    return packed.get(refPath) ?? null;
  });

  const resolveLocalGitRefFast = Effect.fnUntraced(function* (
    repoRoot: string,
    refName: string,
    expectedSha?: string,
  ) {
    if (HEX_SHA_PATTERN.test(refName)) {
      return expectedSha !== undefined && refName.toLowerCase() === expectedSha.toLowerCase()
        ? expectedSha.toLowerCase()
        : null;
    }
    if (!isSafeFastRefName(refName)) return null;
    const dirs = yield* resolveGitDirectoriesFast(repoRoot);
    if (dirs === null) return null;
    // Confirm the repository uses the standard files ref backend (reftable HEAD points to .invalid).
    const headRaw = yield* fileSystem
      .readFileString(path.join(dirs.gitDir, "HEAD"))
      .pipe(Effect.orElseSucceed(() => null));
    if (headRaw === null || headRaw.trim().endsWith("/.invalid")) return null;
    if (refName === "HEAD") {
      return yield* readLooseOrPackedRef(dirs.gitDir, dirs.commonDir, "HEAD");
    }
    if (refName.startsWith("refs/heads/") || refName.startsWith("refs/remotes/")) {
      return yield* readLooseOrPackedRef(dirs.gitDir, dirs.commonDir, refName);
    }
    if (refName.startsWith("refs/")) return null;
    // Defer to git when a tag shares this name so annotated tag peeling and ref precedence stay exact.
    const tagSha = yield* readLooseOrPackedRef(dirs.gitDir, dirs.commonDir, `refs/tags/${refName}`);
    if (tagSha !== null) return null;
    const headBranchSha = yield* readLooseOrPackedRef(
      dirs.gitDir,
      dirs.commonDir,
      `refs/heads/${refName}`,
    );
    if (headBranchSha !== null) return headBranchSha;
    return yield* readLooseOrPackedRef(dirs.gitDir, dirs.commonDir, `refs/remotes/${refName}`);
  });

  const hasLocalBranchPrefixConflictFast = Effect.fnUntraced(function* (
    repoRoot: string,
    prefixes: ReadonlyArray<string>,
  ) {
    if (prefixes.length === 0) return false;
    const dirs = yield* resolveGitDirectoriesFast(repoRoot);
    if (dirs === null) return null;
    const headRaw = yield* fileSystem
      .readFileString(path.join(dirs.gitDir, "HEAD"))
      .pipe(Effect.orElseSucceed(() => null));
    if (headRaw === null || headRaw.trim().endsWith("/.invalid")) return null;
    const packed = yield* readPackedRefs(dirs.commonDir);
    if (packed === null) return null;
    for (const prefix of prefixes) {
      if (!isSafeFastRefName(prefix)) return null;
      const refPath = `refs/heads/${prefix}`;
      if (packed.has(refPath)) return true;
      const info = yield* fileSystem
        .stat(path.join(dirs.commonDir, refPath))
        .pipe(Effect.orElseSucceed(() => null));
      if (info !== null && info.type === "File") return true;
    }
    return false;
  });

  const worktreeCheckedOutOnBranchFast = Effect.fnUntraced(function* (
    worktreePath: string,
    expectedBranch: string,
    expectedHeadSha: string,
  ) {
    const dirs = yield* resolveGitDirectoriesFast(worktreePath);
    if (dirs === null) return false;
    const headRaw = yield* fileSystem
      .readFileString(path.join(dirs.gitDir, "HEAD"))
      .pipe(Effect.orElseSucceed(() => null));
    if (headRaw?.trim() !== `ref: refs/heads/${expectedBranch}`) return false;
    const resolvedSha = yield* readLooseOrPackedRef(
      dirs.gitDir,
      dirs.commonDir,
      `refs/heads/${expectedBranch}`,
    );
    return resolvedSha === expectedHeadSha.toLowerCase();
  });

  const deleteLocalBranchBestEffort = (repoRoot: string, branchName: string) =>
    executeBackgroundGit(
      "StandbyWorktreePool.deleteUnclaimedBranch",
      repoRoot,
      ["branch", "-D", "--", branchName],
      { allowNonZeroExit: true, timeoutMs: STANDBY_SHUTDOWN_REMOVE_TIMEOUT_MS },
    ).pipe(
      Effect.timeoutOption(Duration.millis(STANDBY_SHUTDOWN_REMOVE_TIMEOUT_MS)),
      Effect.ignore,
    );

  const isRepoClaimInFlight = (repoKey: string): boolean => {
    const claimInfo = lastClaimByRepo.get(repoKey);
    if (claimInfo === undefined) return false;
    if (claimInfo.hadClaudeStandby) {
      if (ClaudeDraftPrewarmer.isCwdPendingClaim(claimInfo.realPath)) {
        return true;
      }
      lastClaimByRepo.delete(repoKey);
      return false;
    }
    if (performance.now() - claimInfo.claimedAtMs < STANDBY_COLD_CLAIM_COOLDOWN_MS) {
      return true;
    }
    lastClaimByRepo.delete(repoKey);
    return false;
  };

  const hasReadyOrWarming: StandbyWorktreePoolHandle["hasReadyOrWarming"] = ({
    repoRoot,
    worktreesDirectory,
  }) => {
    if (disposed) return false;
    const repoKey = normalizeRepoKey(path, repoRoot);
    const ready = readyByRepo.get(repoKey);
    if (ready !== undefined && ready.worktreesDirectory === worktreesDirectory) return true;
    const warming = warmingByRepo.get(repoKey);
    return warming !== undefined && warming.worktreesDirectory === worktreesDirectory;
  };

  const hasReadyRepo: StandbyWorktreePoolHandle["hasReadyRepo"] = (repoRoot) => {
    if (disposed) return false;
    return readyByRepo.has(normalizeRepoKey(path, repoRoot));
  };

  const matchesReadyHead: StandbyWorktreePoolHandle["matchesReadyHead"] = Effect.fnUntraced(
    function* ({ repoRoot, refName }: { readonly repoRoot: string; readonly refName: string }) {
      if (disposed) return false;
      const ready = readyByRepo.get(normalizeRepoKey(path, repoRoot));
      if (ready === undefined) return false;
      const normalizedRef = refName === "-" ? "@{-1}" : refName;
      const resolvedSha = yield* resolveLocalGitRefFast(repoRoot, normalizedRef, ready.headSha);
      return resolvedSha !== null && resolvedSha === ready.headSha.toLowerCase();
    },
  );

  const noteProjectUsesWorktrees = (projectId: ProjectId) => {
    projectsUsingWorktrees.delete(projectId);
    projectsUsingWorktrees.add(projectId);
    while (projectsUsingWorktrees.size > MAX_TRACKED_WORKTREE_PROJECTS) {
      const oldest = projectsUsingWorktrees.values().next().value;
      if (oldest === undefined) break;
      projectsUsingWorktrees.delete(oldest);
    }
  };

  const cleanupUnclaimedWorktree = (
    repoRoot: string,
    standbyPath: string,
    realPath?: string,
    precreatedBranch?: string | null,
  ) =>
    ClaudeDraftPrewarmer.disposeStandbyForCwd(standbyPath).pipe(
      Effect.andThen(
        realPath !== undefined && realPath !== standbyPath
          ? ClaudeDraftPrewarmer.disposeStandbyForCwd(realPath)
          : Effect.void,
      ),
      Effect.andThen(
        removeWorktree({ cwd: repoRoot, path: standbyPath, force: true }).pipe(
          Effect.timeoutOption(Duration.millis(STANDBY_SHUTDOWN_REMOVE_TIMEOUT_MS)),
          Effect.ignore,
        ),
      ),
      Effect.andThen(
        precreatedBranch !== undefined && precreatedBranch !== null
          ? deleteLocalBranchBestEffort(repoRoot, precreatedBranch)
          : Effect.void,
      ),
    );

  const checkEligibleRepoHead = Effect.fnUntraced(function* (repoRoot: string) {
    const prefix = yield* executeGit(
      "StandbyWorktreePool.checkRoot",
      repoRoot,
      ["rev-parse", "--show-prefix"],
      { allowNonZeroExit: true, timeoutMs: 5_000 },
    ).pipe(Effect.orElseSucceed(() => null));
    if (prefix === null || prefix.exitCode !== 0) return null;
    if (prefix.stdout.trim() !== "") {
      const tracked = yield* executeGit(
        "StandbyWorktreePool.checkTracked",
        repoRoot,
        ["rev-parse", "--verify", "--quiet", "HEAD:./"],
        { allowNonZeroExit: true, timeoutMs: 5_000 },
      ).pipe(Effect.orElseSucceed(() => null));
      if (tracked === null || tracked.exitCode !== 0) return null;
    }
    const [headResult, submodulesResult, sparsePatterns] = yield* Effect.all(
      [
        executeGit(
          "StandbyWorktreePool.resolveHead",
          repoRoot,
          ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
          { allowNonZeroExit: true, timeoutMs: 5_000 },
        ).pipe(Effect.orElseSucceed(() => null)),
        executeGit(
          "StandbyWorktreePool.checkSubmodules",
          repoRoot,
          ["ls-tree", "-z", "HEAD", "--", ".gitmodules"],
          { allowNonZeroExit: true, timeoutMs: 5_000 },
        ).pipe(Effect.orElseSucceed(() => null)),
        readWorktreeSparsePatterns(repoRoot, "HEAD").pipe(
          Effect.orElseSucceed(() => "unsupported"),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const headSha = headResult?.exitCode === 0 ? headResult.stdout.trim() : "";
    if (headSha.length === 0) return null;
    // Defer submodule or sparse-checkout repositories to standard createWorktree.
    if (
      submodulesResult === null ||
      submodulesResult.exitCode !== 0 ||
      submodulesResult.stdout.length > 0
    ) {
      return null;
    }
    if (sparsePatterns !== null) return null;
    return headSha;
  });

  const ensureWarm: StandbyWorktreePoolHandle["ensureWarm"] = Effect.fn(
    "StandbyWorktreePool.ensureWarm",
  )(function* ({ repoRoot, worktreesDirectory }) {
    if (disposed) return null;
    const repoKey = normalizeRepoKey(path, repoRoot);

    const existingReady = readyByRepo.get(repoKey);
    if (existingReady !== undefined) {
      const stillExists = yield* fileSystem
        .exists(path.join(existingReady.path, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (stillExists && existingReady.worktreesDirectory === worktreesDirectory) {
        return existingReady;
      }
      readyByRepo.delete(repoKey);
      if (stillExists) {
        runFork(
          cleanupUnclaimedWorktree(
            existingReady.repoRoot,
            existingReady.path,
            existingReady.realPath,
            existingReady.precreatedBranch,
          ).pipe(Effect.forkIn(scope)),
        );
      }
    }

    const existingWarming = warmingByRepo.get(repoKey);
    if (existingWarming !== undefined) {
      return yield* Deferred.await(existingWarming.deferred);
    }

    const parentDir = resolveWorktreesDirectory(
      worktreesDirectory,
      worktreesDir,
      path,
      homeDirectory,
    );
    if (parentDir === null) return null;

    const deferred = yield* Deferred.make<StandbyWorktreeEntry | null>();
    const warming: WarmingStandby = {
      deferred,
      fiber: null,
      repoRoot,
      worktreesDirectory,
      standbyPath: null,
      precreatedBranch: null,
    };

    const warmFiber = yield* Effect.gen(function* () {
      const headSha = yield* checkEligibleRepoHead(repoRoot);
      if (headSha === null || disposed) {
        yield* Deferred.succeed(deferred, null);
        return;
      }

      const repoName = path.basename(path.resolve(repoRoot));
      const shortId = (yield* random.uuidV4()).replaceAll("-", "").slice(0, 8);
      const standbyPath = path.resolve(
        repoRoot,
        path.join(parentDir, repoName, `_standby-${shortId}`),
      );
      if (yield* fileSystem.exists(standbyPath).pipe(Effect.orElseSucceed(() => true))) {
        yield* Deferred.succeed(deferred, null);
        return;
      }
      warming.standbyPath = standbyPath;

      const fastPrefixConflict = yield* hasLocalBranchPrefixConflictFast(repoRoot, [
        WORKTREE_BRANCH_PREFIX,
      ]);
      const hasPrefixConflict =
        fastPrefixConflict !== null
          ? fastPrefixConflict
          : yield* executeBackgroundGit(
              "StandbyWorktreePool.checkWarmPrefix",
              repoRoot,
              ["rev-parse", "--verify", "--quiet", `refs/heads/${WORKTREE_BRANCH_PREFIX}^{commit}`],
              { allowNonZeroExit: true, timeoutMs: 5_000 },
            ).pipe(
              Effect.map((result) => result.exitCode === 0),
              Effect.orElseSucceed(() => false),
            );
      const candidateBranch = hasPrefixConflict
        ? `${WORKTREE_BRANCH_PREFIX}-${shortId}`
        : `${WORKTREE_BRANCH_PREFIX}/${shortId}`;
      let precreatedBranch: string | null = candidateBranch;
      warming.precreatedBranch = precreatedBranch;

      let added = yield* executeBackgroundGit(
        "StandbyWorktreePool.createPrebranched",
        repoRoot,
        [
          "-c",
          "checkout.workers=0",
          "worktree",
          "add",
          "-b",
          candidateBranch,
          "--",
          standbyPath,
          headSha,
        ],
        { allowNonZeroExit: true, timeoutMs: STANDBY_WARM_TIMEOUT_MS },
      ).pipe(Effect.orElseSucceed(() => null));

      if ((added === null || added.exitCode !== 0) && !disposed) {
        precreatedBranch = null;
        warming.precreatedBranch = null;
        added = yield* executeBackgroundGit(
          "StandbyWorktreePool.createDetached",
          repoRoot,
          ["-c", "checkout.workers=0", "worktree", "add", "--detach", "--", standbyPath, headSha],
          { allowNonZeroExit: true, timeoutMs: STANDBY_WARM_TIMEOUT_MS },
        ).pipe(Effect.orElseSucceed(() => null));
      }

      if (added === null || added.exitCode !== 0 || disposed) {
        if (added?.exitCode === 0) {
          yield* cleanupUnclaimedWorktree(repoRoot, standbyPath, undefined, precreatedBranch);
        }
        yield* Deferred.succeed(deferred, null);
        return;
      }

      const [realPath, gitDirs] = yield* Effect.all(
        [
          fileSystem.realPath(standbyPath).pipe(Effect.orElseSucceed(() => standbyPath)),
          resolveGitDirectoriesFast(standbyPath),
        ],
        { concurrency: "unbounded" },
      );
      const headPath = gitDirs !== null ? path.join(gitDirs.gitDir, "HEAD") : null;
      const [hasPrimaryRemote, precreatedBase] = yield* Effect.all(
        [
          gitDirs !== null ? hasPrimaryRemoteFast(gitDirs.commonDir) : Effect.succeed(false),
          precreatedBranch !== null && !disposed
            ? resolveBranchBase(repoRoot, "HEAD").pipe(Effect.orElseSucceed(() => null))
            : Effect.succeed(null),
        ],
        { concurrency: "unbounded" },
      );
      let precreatedBaseWritten = false;
      if (precreatedBranch !== null && precreatedBase !== null && !disposed) {
        const wroteBase = yield* writeConfigValue({
          cwd: repoRoot,
          key: branchBaseConfigKey(precreatedBranch),
          value: precreatedBase.branchName,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (wroteBase && precreatedBase.baseRef.startsWith("refs/remotes/")) {
          precreatedBaseWritten = yield* writeConfigValue({
            cwd: repoRoot,
            key: `branch.${precreatedBranch}.t3-merge-base-ref`,
            value: precreatedBase.baseRef,
          }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        } else {
          precreatedBaseWritten = wroteBase;
        }
      }
      const entry: StandbyWorktreeEntry = {
        path: standbyPath,
        realPath,
        repoRoot,
        worktreesDirectory,
        headSha,
        precreatedBranch,
        precreatedBaseBranch: precreatedBaseWritten ? (precreatedBase?.branchName ?? null) : null,
        precreatedBaseRef: precreatedBaseWritten ? (precreatedBase?.baseRef ?? null) : null,
        headPath,
        hasPrimaryRemote,
        createdAtMs: yield* Clock.currentTimeMillis,
      };
      // Enforce strictly at most 1 standby worktree per active repository.
      const superseded = readyByRepo.get(repoKey);
      readyByRepo.set(repoKey, entry);
      if (superseded !== undefined && superseded.path !== entry.path) {
        yield* cleanupUnclaimedWorktree(
          superseded.repoRoot,
          superseded.path,
          superseded.realPath,
          superseded.precreatedBranch,
        );
      }
      // Refresh the detached worktree's index in background so status is hot before Enter.
      yield* refreshWorktreeIndexAsync(standbyPath).pipe(Effect.ignore);
      yield* Deferred.succeed(deferred, entry);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (warmingByRepo.get(repoKey) === warming) {
            warmingByRepo.delete(repoKey);
          }
        }).pipe(Effect.andThen(Deferred.succeed(deferred, null).pipe(Effect.ignore))),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );

    warming.fiber = warmFiber;
    warmingByRepo.set(repoKey, warming);
    return yield* Deferred.await(deferred);
  });

  const claim: StandbyWorktreePoolHandle["claim"] = Effect.fn("StandbyWorktreePool.claim")(
    function* (input) {
      if (disposed) return null;
      const repoKey = normalizeRepoKey(path, input.repoRoot);

      // Cancel any pending background replenishment timer before claiming.
      const timer = replenishTimersByRepo.get(repoKey);
      if (timer !== undefined) {
        replenishTimersByRepo.delete(repoKey);
        yield* Fiber.interrupt(timer).pipe(Effect.ignore);
      }

      let entry = readyByRepo.get(repoKey);
      if (entry !== undefined) {
        readyByRepo.delete(repoKey);
      } else {
        const warming = warmingByRepo.get(repoKey);
        if (warming !== undefined && warming.worktreesDirectory === input.worktreesDirectory) {
          const joined = yield* Deferred.await(warming.deferred).pipe(
            Effect.timeoutOption(Duration.millis(STANDBY_CLAIM_JOIN_TIMEOUT_MS)),
          );
          if (Option.isSome(joined) && joined.value !== null) {
            const ready = readyByRepo.get(repoKey);
            if (ready !== undefined && ready.path === joined.value.path) {
              readyByRepo.delete(repoKey);
              entry = ready;
            }
          }
        }
      }

      if (entry === undefined) return null;

      if (entry.worktreesDirectory !== input.worktreesDirectory) {
        runFork(
          cleanupUnclaimedWorktree(
            entry.repoRoot,
            entry.path,
            entry.realPath,
            entry.precreatedBranch,
          ).pipe(Effect.forkIn(scope)),
        );
        return null;
      }

      // Immediately protect this worktree's warm Claude session BEFORE any async yield so
      // launch-transition draft hints cannot create a second worktree and evict P1's warm CLI.
      const claimedEntry = entry;
      const hadClaudeStandby = ClaudeDraftPrewarmer.hasStandbyForCwd([
        claimedEntry.realPath,
        claimedEntry.path,
      ]);
      if (hadClaudeStandby) {
        ClaudeDraftPrewarmer.protectClaimedCwd(
          [claimedEntry.realPath, claimedEntry.path],
          STANDBY_PENDING_CLAIM_TTL_MS,
        );
      }
      lastClaimByRepo.set(repoKey, {
        realPath: claimedEntry.realPath,
        claimedAtMs: performance.now(),
        hadClaudeStandby,
      });

      const releasePendingClaimOnAbort = () => {
        clearFreshClaimedWorktreeMetadata(claimedEntry.path);
        if (lastClaimByRepo.get(repoKey)?.realPath === claimedEntry.realPath) {
          lastClaimByRepo.delete(repoKey);
        }
        if (hadClaudeStandby) {
          ClaudeDraftPrewarmer.clearPendingClaim(claimedEntry.realPath);
        }
      };

      const targetRef = input.startRef === "-" ? "@{-1}" : input.startRef;
      const canTryPrecreatedBranch =
        input.canReusePrecreatedBranch === true && claimedEntry.precreatedBranch !== null;

      const [worktreeGitExists, fastTargetSha, precreatedBranchVerified] = yield* Effect.all(
        [
          fileSystem
            .exists(path.join(claimedEntry.path, ".git"))
            .pipe(Effect.orElseSucceed(() => false)),
          resolveLocalGitRefFast(input.repoRoot, targetRef, claimedEntry.headSha),
          canTryPrecreatedBranch
            ? worktreeCheckedOutOnBranchFast(
                claimedEntry.path,
                claimedEntry.precreatedBranch!,
                claimedEntry.headSha,
              )
            : Effect.succeed(false),
        ],
        { concurrency: "unbounded" },
      );

      if (!worktreeGitExists) {
        releasePendingClaimOnAbort();
        yield* ClaudeDraftPrewarmer.disposeStandbyForCwd(claimedEntry.path);
        yield* ClaudeDraftPrewarmer.disposeStandbyForCwd(claimedEntry.realPath);
        if (claimedEntry.precreatedBranch !== null) {
          runFork(
            deleteLocalBranchBestEffort(claimedEntry.repoRoot, claimedEntry.precreatedBranch).pipe(
              Effect.forkIn(scope),
            ),
          );
        }
        return null;
      }

      const targetSha =
        fastTargetSha ??
        (yield* executeGit(
          "StandbyWorktreePool.resolveTarget",
          input.repoRoot,
          ["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`],
          { allowNonZeroExit: true, timeoutMs: 5_000 },
        ).pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
          Effect.orElseSucceed(() => ""),
        ));
      if (targetSha.length === 0) {
        releasePendingClaimOnAbort();
        // Put the untouched standby back so normal createWorktree reports the bad base ref.
        if (!disposed && !readyByRepo.has(repoKey)) {
          readyByRepo.set(repoKey, claimedEntry);
        }
        return null;
      }

      const targetMatchesHead = targetSha.toLowerCase() === claimedEntry.headSha.toLowerCase();
      let effectiveBranch: string;
      let reusedPrecreatedBranch = false;

      if (canTryPrecreatedBranch && targetMatchesHead && precreatedBranchVerified) {
        // Zero-subprocess fast path: standby worktree is already checked out on a unique
        // temporary branch at the exact target commit.
        effectiveBranch = claimedEntry.precreatedBranch!;
        reusedPrecreatedBranch = true;
      } else {
        if (!targetMatchesHead) {
          // Verify a moved target commit still has no submodules or sparse patterns before reusing.
          const [submodulesResult, sparsePatterns] = yield* Effect.all(
            [
              executeGit(
                "StandbyWorktreePool.checkTargetSubmodules",
                input.repoRoot,
                ["ls-tree", "-z", targetSha, "--", ".gitmodules"],
                { allowNonZeroExit: true, timeoutMs: 5_000 },
              ).pipe(Effect.orElseSucceed(() => null)),
              readWorktreeSparsePatterns(input.repoRoot, targetSha).pipe(
                Effect.orElseSucceed(() => "unsupported"),
              ),
            ],
            { concurrency: "unbounded" },
          );
          if (
            submodulesResult === null ||
            submodulesResult.exitCode !== 0 ||
            submodulesResult.stdout.length > 0 ||
            sparsePatterns !== null
          ) {
            releasePendingClaimOnAbort();
            if (!disposed && !readyByRepo.has(repoKey)) {
              readyByRepo.set(repoKey, claimedEntry);
            }
            return null;
          }
        }

        const branchParts =
          input.flattenBranchOnConflict !== undefined ? input.branch.split("/") : [];
        const branchPrefixes =
          branchParts.length > 1
            ? Array.from({ length: branchParts.length - 1 }, (_, index) =>
                branchParts.slice(0, index + 1).join("/"),
              )
            : [];
        let hasPrefixConflict = false;
        if (branchPrefixes.length > 0) {
          const fastConflict = yield* hasLocalBranchPrefixConflictFast(
            input.repoRoot,
            branchPrefixes,
          );
          if (fastConflict !== null) {
            hasPrefixConflict = fastConflict;
          } else {
            const prefixConflicts = yield* Effect.forEach(
              branchPrefixes,
              (prefix) =>
                executeGit(
                  "StandbyWorktreePool.checkBranchPrefix",
                  input.repoRoot,
                  ["rev-parse", "--verify", "--quiet", `refs/heads/${prefix}^{commit}`],
                  { allowNonZeroExit: true, timeoutMs: 5_000 },
                ).pipe(
                  Effect.map((result) => result.exitCode === 0),
                  Effect.orElseSucceed(() => false),
                ),
              { concurrency: "unbounded" },
            );
            hasPrefixConflict = prefixConflicts.some(Boolean);
          }
        }

        effectiveBranch =
          hasPrefixConflict && input.flattenBranchOnConflict !== undefined
            ? input.flattenBranchOnConflict === "replace-slashes"
              ? input.branch.replaceAll("/", "-")
              : flattenTemporaryWorktreeBranchName(input.branch)
            : input.branch;

        const branchFlag = effectiveBranch === claimedEntry.precreatedBranch ? "-B" : "-b";
        const checkoutArgs = targetMatchesHead
          ? ["checkout", "-q", branchFlag, effectiveBranch]
          : ["checkout", "-q", branchFlag, effectiveBranch, targetSha];
        const checkedOut = yield* executeGit(
          "StandbyWorktreePool.checkoutBranch",
          claimedEntry.path,
          checkoutArgs,
          { allowNonZeroExit: true, timeoutMs: 30_000 },
        ).pipe(Effect.orElseSucceed(() => null));

        if (checkedOut === null || checkedOut.exitCode !== 0) {
          releasePendingClaimOnAbort();
          runFork(
            cleanupUnclaimedWorktree(
              claimedEntry.repoRoot,
              claimedEntry.path,
              claimedEntry.realPath,
              claimedEntry.precreatedBranch,
            ).pipe(Effect.forkIn(scope)),
          );
          return null;
        }

        if (
          claimedEntry.precreatedBranch !== null &&
          claimedEntry.precreatedBranch !== effectiveBranch
        ) {
          runFork(
            Effect.sleep(Duration.millis(STANDBY_POST_CLAIM_BOOKKEEPING_DELAY_MS)).pipe(
              Effect.andThen(
                deleteLocalBranchBestEffort(claimedEntry.repoRoot, claimedEntry.precreatedBranch),
              ),
              Effect.forkIn(scope),
            ),
          );
        }

        if (!targetMatchesHead) {
          yield* refreshWorktreeIndexAsync(claimedEntry.path).pipe(Effect.ignore);
        }
      }

      if (input.onWorktreeClaimed !== undefined) {
        yield* Effect.uninterruptible(input.onWorktreeClaimed(claimedEntry.path, effectiveBranch));
      }

      const trimmedBaseRef = input.baseRefName.trim();
      const prewrittenBaseMatches =
        reusedPrecreatedBranch &&
        claimedEntry.precreatedBaseBranch !== null &&
        (trimmedBaseRef === "HEAD" ||
          trimmedBaseRef === "@" ||
          trimmedBaseRef === claimedEntry.precreatedBaseBranch ||
          trimmedBaseRef === claimedEntry.precreatedBaseRef ||
          `refs/heads/${trimmedBaseRef}` === claimedEntry.precreatedBaseRef);

      const resolvedBaseRefName =
        prewrittenBaseMatches && claimedEntry.precreatedBaseBranch !== null
          ? claimedEntry.precreatedBaseBranch
          : trimmedBaseRef.length > 0 && trimmedBaseRef !== "HEAD" && trimmedBaseRef !== "@"
            ? trimmedBaseRef
            : claimedEntry.precreatedBaseBranch;
      recordFreshClaimedWorktreeMetadata({
        path: claimedEntry.path,
        realPath: claimedEntry.realPath,
        refName: effectiveBranch,
        baseRefName: resolvedBaseRefName,
        headPath: claimedEntry.headPath,
        hasPrimaryRemote: claimedEntry.hasPrimaryRemote,
        claimedAtMs: performance.now(),
      });

      // Write branch base metadata asynchronously only when warm pre-write did not already match.
      if (input.baseRefName.length > 0 && !prewrittenBaseMatches) {
        const claimedBranch = effectiveBranch;
        const repoRoot = input.repoRoot;
        const baseRefName = input.baseRefName;
        runFork(
          Effect.sleep(Duration.millis(STANDBY_POST_CLAIM_BOOKKEEPING_DELAY_MS)).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const base = yield* resolveBranchBase(repoRoot, baseRefName);
                if (base === null) return;
                yield* writeConfigValue({
                  cwd: repoRoot,
                  key: branchBaseConfigKey(claimedBranch),
                  value: base.branchName,
                });
                if (base.baseRef.startsWith("refs/remotes/")) {
                  yield* writeConfigValue({
                    cwd: repoRoot,
                    key: `branch.${claimedBranch}.t3-merge-base-ref`,
                    value: base.baseRef,
                  });
                }
              }),
            ),
            Effect.ignore,
            Effect.forkIn(scope),
          ),
        );
      }

      return {
        worktree: {
          path: claimedEntry.path,
          realPath: claimedEntry.realPath,
          refName: effectiveBranch,
        },
        headSha: targetSha,
      };
    },
  );

  const scheduleReplenish: StandbyWorktreePoolHandle["scheduleReplenish"] = ({
    projectId,
    repoRoot,
    worktreesDirectory,
  }) => {
    if (disposed) return;
    noteProjectUsesWorktrees(projectId);
    const repoKey = normalizeRepoKey(path, repoRoot);
    const existingTimer = replenishTimersByRepo.get(repoKey);
    const fiber = runFork(
      Effect.gen(function* () {
        if (existingTimer !== undefined) {
          yield* Fiber.interrupt(existingTimer).pipe(Effect.ignore);
        }
        yield* Effect.sleep(Duration.millis(STANDBY_REPLENISH_DELAY_MS));
        // Wait for an in-flight turn claim to finish consuming its standby Claude session so
        // disk replenishment never competes with first-word latency. Never spawns a Claude CLI.
        const waitDeadline = performance.now() + STANDBY_PENDING_CLAIM_TTL_MS;
        while (!disposed && isRepoClaimInFlight(repoKey) && performance.now() < waitDeadline) {
          yield* Effect.sleep(Duration.millis(STANDBY_REPLENISH_POLL_MS));
        }
        if (disposed) return;
        yield* ensureWarm({ repoRoot, worktreesDirectory });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (replenishTimersByRepo.get(repoKey) === fiber) {
              replenishTimersByRepo.delete(repoKey);
            }
          }),
        ),
        Effect.ignore,
      ),
    );
    replenishTimersByRepo.set(repoKey, fiber);
  };

  const readT3JsonEnvMode = (projectRoot: string) =>
    fileSystem.readFileString(path.join(projectRoot, T3_PROJECT_FILE_NAME)).pipe(
      Effect.map((raw) => parseT3ProjectFile(raw)?.defaultThreadEnvMode ?? null),
      Effect.orElseSucceed(() => null),
    );

  const triggerDraftWarm: StandbyWorktreePoolHandle["triggerDraftWarm"] = (input) => {
    if (disposed) return;
    const repoKey = normalizeRepoKey(path, input.projectRoot);
    if (isRepoClaimInFlight(repoKey)) return;
    runFork(
      Effect.gen(function* () {
        // Yield past the immediate Ctrl+N composer paint/input window before spawning git/Claude prewarm.
        yield* Effect.sleep(Duration.millis(STANDBY_DRAFT_WARM_DEFER_MS));
        if (disposed || isRepoClaimInFlight(repoKey)) return;
        draftForgeWarmer?.(input.projectId);
        const resolved = resolveProjectSettings(input.settings, input.projectId).settings;
        let envMode: ThreadEnvMode | null =
          resolved.defaultThreadEnvMode ?? input.defaultThreadEnvMode ?? null;
        if (envMode === null) {
          envMode = yield* readT3JsonEnvMode(input.projectRoot);
        }
        if (isRepoClaimInFlight(repoKey)) return;
        const usesWorktree = envMode === "worktree" || projectsUsingWorktrees.has(input.projectId);

        const lastSelection = ClaudeDraftPrewarmer.lastClaudeSelectionForProject(input.projectId);
        const configuredModel =
          resolved.defaultModelSelection ??
          input.defaultModelSelection ??
          input.settings.fallbackModelSelection;
        const claudeTarget =
          configuredModel !== null
            ? ClaudeDraftPrewarmer.hasRegisteredInstance(configuredModel.instanceId)
              ? lastSelection !== undefined &&
                lastSelection.modelSelection.instanceId === configuredModel.instanceId
                ? lastSelection
                : {
                    modelSelection: configuredModel,
                    runtimeMode: resolved.defaultRuntimeMode,
                  }
              : null
            : (lastSelection ??
              (yield* ClaudeDraftPrewarmer.defaultRegisteredClaudeSelection(
                resolved.defaultRuntimeMode,
              )));

        if (usesWorktree) {
          const entry = yield* ensureWarm({
            repoRoot: input.projectRoot,
            worktreesDirectory: resolved.worktreesDirectory,
          });
          if (
            entry !== null &&
            !input.hasSetupScript &&
            claudeTarget !== null &&
            !isRepoClaimInFlight(repoKey)
          ) {
            ClaudeDraftPrewarmer.triggerWarm({
              projectId: input.projectId,
              cwd: entry.realPath,
              modelSelection: claudeTarget.modelSelection,
              runtimeMode: claudeTarget.runtimeMode,
              settings: input.settings,
            });
          }
          return;
        }

        if (claudeTarget !== null && !isRepoClaimInFlight(repoKey)) {
          ClaudeDraftPrewarmer.triggerWarm({
            projectId: input.projectId,
            cwd: input.projectRoot,
            modelSelection: claudeTarget.modelSelection,
            runtimeMode: claudeTarget.runtimeMode,
            settings: input.settings,
          });
        }
      }).pipe(Effect.ignore, Effect.forkIn(scope)),
    );
  };

  const disposeAll: Effect.Effect<void> = Effect.gen(function* () {
    if (disposed) return;
    disposed = true;
    freshClaimedWorktrees.clear();
    lastClaimByRepo.clear();
    const timers = Array.from(replenishTimersByRepo.values());
    replenishTimersByRepo.clear();
    for (const timer of timers) {
      yield* Fiber.interrupt(timer).pipe(Effect.ignore);
    }
    // Kill any standby Claude CLI BEFORE removing unclaimed standby worktree directories.
    yield* ClaudeDraftPrewarmer.disposeActiveStandby;

    const toRemove: Array<{
      readonly repoRoot: string;
      readonly path: string;
      readonly precreatedBranch: string | null;
    }> = [];
    for (const entry of readyByRepo.values()) {
      toRemove.push({
        repoRoot: entry.repoRoot,
        path: entry.path,
        precreatedBranch: entry.precreatedBranch,
      });
    }
    readyByRepo.clear();

    const warmings = Array.from(warmingByRepo.values());
    warmingByRepo.clear();
    for (const warming of warmings) {
      if (warming.fiber !== null) {
        yield* Fiber.interrupt(warming.fiber).pipe(Effect.ignore);
      }
      yield* Deferred.succeed(warming.deferred, null).pipe(Effect.ignore);
      if (warming.standbyPath !== null) {
        toRemove.push({
          repoRoot: warming.repoRoot,
          path: warming.standbyPath,
          precreatedBranch: warming.precreatedBranch,
        });
      }
    }

    yield* Effect.forEach(
      toRemove,
      (target) =>
        removeWorktree({ cwd: target.repoRoot, path: target.path, force: true }).pipe(
          Effect.timeoutOption(Duration.millis(STANDBY_SHUTDOWN_REMOVE_TIMEOUT_MS)),
          Effect.ignore,
          Effect.andThen(
            target.precreatedBranch !== null
              ? deleteLocalBranchBestEffort(target.repoRoot, target.precreatedBranch)
              : Effect.void,
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  const handle: StandbyWorktreePoolHandle = {
    ensureWarm,
    hasReadyOrWarming,
    hasReadyRepo,
    matchesReadyHead,
    isClaimInFlight: (repoRoot) => isRepoClaimInFlight(normalizeRepoKey(path, repoRoot)),
    claim,
    scheduleReplenish,
    noteProjectUsesWorktrees,
    triggerDraftWarm,
    disposeAll,
  };

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      activePool = handle;
    }),
    () =>
      Effect.sync(() => {
        if (activePool === handle) {
          activePool = undefined;
        }
      }).pipe(Effect.andThen(disposeAll)),
  );

  return handle;
});

export const triggerActiveDraftWarm = (input: DraftWarmHintInput): void => {
  activePool?.triggerDraftWarm(input);
};

export const hasActiveStandbyWorktree = (repoRoot: string, worktreesDirectory: string): boolean =>
  activePool?.hasReadyOrWarming({ repoRoot, worktreesDirectory }) ?? false;

export const hasReadyStandbyWorktree = (repoRoot: string): boolean =>
  activePool?.hasReadyRepo(repoRoot) ?? false;

export const matchesActiveStandbyHead = (
  repoRoot: string,
  refName: string,
): Effect.Effect<boolean> =>
  activePool !== undefined
    ? activePool.matchesReadyHead({ repoRoot, refName })
    : Effect.succeed(false);

export const isActiveRepoClaimInFlight = (repoRoot: string): boolean =>
  activePool?.isClaimInFlight(repoRoot) ?? false;

export const claimActiveStandbyWorktree = (
  input: ClaimStandbyWorktreeInput,
): Effect.Effect<ClaimedStandbyWorktree | null> =>
  activePool !== undefined ? activePool.claim(input) : Effect.succeed(null);

export const scheduleActiveStandbyReplenish = (input: {
  readonly projectId: ProjectId;
  readonly repoRoot: string;
  readonly worktreesDirectory: string;
}): void => {
  activePool?.scheduleReplenish(input);
};
