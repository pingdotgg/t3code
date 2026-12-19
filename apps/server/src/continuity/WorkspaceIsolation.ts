// oxlint-disable effecttsgo/node-builtin-import -- synchronous path joins, SHA-256 digests, O_NOFOLLOW | O_NONBLOCK bounded reads, and read-only git scope inspection
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ContinuityWorkspaceInfo, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";

export interface LeaseRow {
  readonly canonical_root: string;
  readonly thread_id: string;
  readonly contract_id: string;
  readonly generation: number;
  readonly admitted_run_id: string | null;
  readonly acquired_at: string;
  readonly expires_at: string;
  readonly released_at: string | null;
}

function isLinkedWorktreeHeadPath(headPath: string | null): boolean {
  if (headPath === null) return false;
  return /[/\\]\.git[/\\]worktrees[/\\]/i.test(headPath);
}

const MAX_DIGEST_FILE_BYTES = 512 * 1_024;
const MAX_DIGEST_FILES = 256;
const MAX_IGNORED_DIR_DEPTH = 4;
const IGNORED_DIR_SKIP_NAMES = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "target",
  ".turbo",
  ".cache",
  "out",
]);

function hashBytes(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

function hashText(text: string): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function formatStatFallback(info: FileSystem.File.Info): string {
  return `stat:${String(info.size)}:${String(info.mtime)}`;
}

async function hashRegularFileBoundedRaw(fullPath: string): Promise<string> {
  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  const handle = await NodeFSP.open(fullPath, openFlags);
  try {
    const openStat = await handle.stat();
    if (!openStat.isFile()) {
      return "type:non-regular";
    }
    if (openStat.size > MAX_DIGEST_FILE_BYTES) {
      return `stat:${String(openStat.size)}:${String(Math.trunc(openStat.mtimeMs))}`;
    }
    // Cap reads at MAX_DIGEST_FILE_BYTES + 1 so growing/special files cannot exhaust RAM.
    const buffer = new Uint8Array(MAX_DIGEST_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_DIGEST_FILE_BYTES) {
      return `stat:${String(openStat.size)}:${String(Math.trunc(openStat.mtimeMs))}`;
    }
    return hashBytes(buffer.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

class ContinuityGitReadError extends Schema.TaggedError<ContinuityGitReadError>()(
  "ContinuityGitReadError",
  {
    cause: Schema.Defect(),
  },
) {}

function runGitReadOnly(
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string, ContinuityGitReadError> {
  return Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        NodeChildProcess.execFile(
          "git",
          [...args],
          {
            cwd,
            encoding: "utf8",
            maxBuffer: 8 * 1_024 * 1_024,
            timeout: 10_000,
          },
          (error, stdout) => {
            if (error !== null) {
              reject(error);
              return;
            }
            resolve(stdout);
          },
        );
      }),
    catch: (cause) => new ContinuityGitReadError({ cause }),
  });
}

async function resolveDeepestRealPath(targetPath: string): Promise<string> {
  let current = targetPath;
  const suffix: Array<string> = [];
  while (true) {
    try {
      const real = await NodeFSP.realpath(current);
      return suffix.length === 0 ? real : NodePath.join(real, ...suffix.toReversed());
    } catch {
      const parent = NodePath.dirname(current);
      if (parent === current) return targetPath;
      suffix.push(NodePath.basename(current));
      current = parent;
    }
  }
}

async function checkEscapingSymlink(canonicalRoot: string, fullPath: string): Promise<boolean> {
  const realRoot = await resolveDeepestRealPath(canonicalRoot);
  let stat: NodeFS.Stats;
  try {
    stat = await NodeFSP.lstat(fullPath);
  } catch {
    const realTarget = await resolveDeepestRealPath(fullPath);
    return !(realTarget === realRoot || realTarget.startsWith(`${realRoot}${NodePath.sep}`));
  }
  if (stat.isSymbolicLink()) {
    let linkTarget: string;
    try {
      linkTarget = await NodeFSP.readlink(fullPath);
    } catch {
      return true;
    }
    const resolvedTarget = NodePath.resolve(NodePath.dirname(fullPath), linkTarget);
    const realTarget = await resolveDeepestRealPath(resolvedTarget);
    return !(realTarget === realRoot || realTarget.startsWith(`${realRoot}${NodePath.sep}`));
  }
  const realTarget = await resolveDeepestRealPath(fullPath);
  return !(realTarget === realRoot || realTarget.startsWith(`${realRoot}${NodePath.sep}`));
}

function parsePorcelainStatusZ(output: string): {
  readonly dirtyPaths: Array<string>;
  readonly ignoredEntries: Array<string>;
} {
  const tokens = output.split("\0");
  const dirtyPaths: Array<string> = [];
  const ignoredEntries: Array<string> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const entryPath = token.slice(3);
    if (xy === "!!") {
      ignoredEntries.push(entryPath);
      continue;
    }
    dirtyPaths.push(entryPath);
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      const origPath = tokens[index + 1];
      if (origPath !== undefined && origPath.length > 0) {
        dirtyPaths.push(origPath);
      }
      index += 1;
    }
  }
  return { dirtyPaths, ignoredEntries };
}

async function collectIgnoredDirTags(
  dirPath: string,
  depth: number,
  budget: { filesVisited: number },
  parts: Array<string>,
): Promise<void> {
  const entries = await NodeFSP.readdir(dirPath, { withFileTypes: true }).catch(() => null);
  if (entries === null) {
    parts.push("unreadable");
    return;
  }
  const sorted = entries.toSorted((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (budget.filesVisited >= MAX_DIGEST_FILES) {
      parts.push("truncated");
      return;
    }
    const childPath = NodePath.join(dirPath, entry.name);
    const childStat = await NodeFSP.lstat(childPath).catch(() => null);
    if (childStat === null) {
      parts.push(`${entry.name}:missing`);
      continue;
    }
    if (childStat.isSymbolicLink()) {
      const target = await NodeFSP.readlink(childPath).catch(() => "unreadable");
      budget.filesVisited += 1;
      parts.push(`${entry.name}:symlink:${hashText(target)}`);
      continue;
    }
    if (childStat.isDirectory()) {
      if (IGNORED_DIR_SKIP_NAMES.has(entry.name) || depth >= MAX_IGNORED_DIR_DEPTH) {
        parts.push(`${entry.name}:dir:${String(Math.trunc(childStat.mtimeMs))}`);
        if (depth >= MAX_IGNORED_DIR_DEPTH && !IGNORED_DIR_SKIP_NAMES.has(entry.name)) {
          parts.push("truncated");
        }
        continue;
      }
      const subParts: Array<string> = [];
      await collectIgnoredDirTags(childPath, depth + 1, budget, subParts);
      parts.push(`${entry.name}:dir:${hashText(subParts.join("|"))}`);
      continue;
    }
    budget.filesVisited += 1;
    if (!childStat.isFile()) {
      parts.push(`${entry.name}:type:non-regular`);
      continue;
    }
    const fileHash = await hashRegularFileBoundedRaw(childPath).catch(() => "unreadable");
    parts.push(`${entry.name}:file:${fileHash}`);
  }
}

async function tagIgnoredEntry(fullPath: string, isDir: boolean): Promise<string> {
  try {
    const stat = await NodeFSP.lstat(fullPath);
    if (stat.isSymbolicLink()) {
      const target = await NodeFSP.readlink(fullPath).catch(() => "unreadable");
      return `symlink:${hashText(target)}`;
    }
    if (isDir || stat.isDirectory()) {
      const base = NodePath.basename(fullPath);
      if (IGNORED_DIR_SKIP_NAMES.has(base)) {
        return `dir:${String(Math.trunc(stat.mtimeMs))}`;
      }
      const parts: Array<string> = [`dir:${String(Math.trunc(stat.mtimeMs))}`];
      await collectIgnoredDirTags(fullPath, 0, { filesVisited: 0 }, parts);
      return `dir:${hashText(parts.join("|"))}`;
    }
    if (!stat.isFile()) return "type:non-regular";
    return `file:${await hashRegularFileBoundedRaw(fullPath)}`;
  } catch {
    return "unreadable";
  }
}

export interface WorkingTreeInspection {
  readonly headSha: string | null;
  readonly statusDigest: string | null;
  readonly dirtyPaths: ReadonlyArray<string>;
  readonly ignoredSnapshot: ReadonlyMap<string, string>;
  readonly capped: boolean;
  readonly hasEscapingSymlink: boolean;
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const sql = yield* SqlClient.SqlClient;

  const resolveCanonicalRoot = Effect.fn("WorkspaceIsolation.resolveCanonicalRoot")(function* (
    cwd: string | null,
  ) {
    if (cwd === null || cwd.trim().length === 0) return null;
    const repoRoot = yield* gitWorkflow.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
    const candidate = repoRoot ?? cwd;
    return yield* fileSystem.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate));
  });

  const hashRegularFileBounded = (fullPath: string) =>
    Effect.tryPromise({
      try: () => hashRegularFileBoundedRaw(fullPath),
      catch: () => "unreadable",
    });

  const hashPathContentTag = (canonicalRoot: string, filePath: string) => {
    const fullPath = NodePath.join(canonicalRoot, filePath);
    return fileSystem.lstat(fullPath).pipe(
      Effect.flatMap((info) => {
        if (info.type === "SymbolicLink") {
          return fileSystem.readLink(fullPath).pipe(
            Effect.map((target) => `symlink:${hashText(target)}`),
            Effect.orElseSucceed(() => "symlink:unreadable"),
          );
        }
        if (info.type !== "File") {
          return Effect.succeed(`type:${info.type}`);
        }
        if (info.size > MAX_DIGEST_FILE_BYTES) {
          return Effect.succeed(formatStatFallback(info));
        }
        return hashRegularFileBounded(fullPath).pipe(Effect.orElseSucceed(() => "unreadable"));
      }),
      Effect.orElseSucceed(() => "missing"),
    );
  };

  const computeWorkingTreeDigest = Effect.fn("WorkspaceIsolation.computeWorkingTreeDigest")(
    function* (
      canonicalRoot: string | null,
      files: ReadonlyArray<{
        readonly path: string;
        readonly insertions: number;
        readonly deletions: number;
      }>,
      filesDigest?: string,
      extraTags?: ReadonlyArray<string>,
    ) {
      if (
        (files.length === 0 || canonicalRoot === null) &&
        (extraTags === undefined || extraTags.length === 0) &&
        filesDigest &&
        filesDigest.length > 0
      ) {
        return filesDigest;
      }
      const sorted = [...files].toSorted((left, right) => left.path.localeCompare(right.path));
      const parts: Array<string> = [];
      for (let index = 0; index < sorted.length; index += 1) {
        const file = sorted[index]!;
        if (index >= MAX_DIGEST_FILES) {
          parts.push(`${file.path}:${file.insertions}:${file.deletions}:capped`);
          continue;
        }
        const contentTag =
          canonicalRoot === null ? "no-root" : yield* hashPathContentTag(canonicalRoot, file.path);
        parts.push(`${file.path}:${file.insertions}:${file.deletions}:${contentTag}`);
      }
      if (sorted.length > MAX_DIGEST_FILES) {
        parts.push(`truncated:${sorted.length}`);
      }
      if (extraTags !== undefined) {
        for (const tag of extraTags) {
          parts.push(tag);
        }
      }
      return NodeCrypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
    },
  );

  const inspectRealGitSnapshot = Effect.fn("WorkspaceIsolation.inspectRealGitSnapshot")(function* (
    canonicalRoot: string,
    options?: { readonly baseHeadSha?: string | null },
  ) {
    const headRes = yield* runGitReadOnly(canonicalRoot, ["rev-parse", "HEAD"]).pipe(Effect.result);
    if (headRes._tag === "Failure") return null;
    const headSha = headRes.success.trim();
    if (headSha.length === 0) return null;

    const statusRes = yield* runGitReadOnly(canonicalRoot, [
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
      "--ignored=matching",
    ]).pipe(Effect.result);
    if (statusRes._tag === "Failure") return null;
    const parsed = parsePorcelainStatusZ(statusRes.success);

    const lsFilesRes = yield* runGitReadOnly(canonicalRoot, ["ls-files", "-v", "-z"]).pipe(
      Effect.result,
    );
    if (lsFilesRes._tag === "Failure") return null;

    const lsStageRes = yield* runGitReadOnly(canonicalRoot, ["ls-files", "-s", "-z"]).pipe(
      Effect.result,
    );
    if (lsStageRes._tag === "Failure") return null;
    const trackedSymlinkPaths: Array<string> = [];
    for (const token of lsStageRes.success.split("\0")) {
      if (!token.startsWith("120000 ")) continue;
      const tabIndex = token.indexOf("\t");
      if (tabIndex === -1) continue;
      const symlinkPath = token.slice(tabIndex + 1);
      if (symlinkPath.length > 0) trackedSymlinkPaths.push(symlinkPath);
    }

    const dirtySet = new Set<string>(parsed.dirtyPaths);
    const extraTags: Array<string> = [];
    // Git hides changes to files flagged skip-worktree (S) or assume-unchanged (lowercase).
    const flaggedTokens = lsFilesRes.success.split("\0").filter((token) => /^[Sa-z] /.test(token));
    if (flaggedTokens.length > MAX_DIGEST_FILES) {
      return {
        headSha,
        statusDigest: null,
        dirtyPaths: [...dirtySet].toSorted(),
        ignoredSnapshot: new Map<string, string>(),
        capped: true,
        hasEscapingSymlink: false,
      } satisfies WorkingTreeInspection;
    }
    for (const token of flaggedTokens) {
      const trackedPath = token.slice(2);
      const contentTag = yield* hashPathContentTag(canonicalRoot, trackedPath);
      extraTags.push(`flagged:${token[0]!}:${trackedPath}:${contentTag}`);
      // hash-object follows symlinks, so a swapped-in link to identical bytes would look clean.
      if (/^(symlink:|type:|missing$)/.test(contentTag)) {
        dirtySet.add(trackedPath);
        continue;
      }
      const [diskHashRes, headHashRes] = yield* Effect.all([
        runGitReadOnly(canonicalRoot, ["hash-object", "--", trackedPath]).pipe(Effect.result),
        runGitReadOnly(canonicalRoot, ["rev-parse", `HEAD:${trackedPath}`]).pipe(Effect.result),
      ]);
      if (
        diskHashRes._tag === "Failure" ||
        headHashRes._tag === "Failure" ||
        diskHashRes.success.trim() !== headHashRes.success.trim()
      ) {
        dirtySet.add(trackedPath);
      }
    }

    if (
      options?.baseHeadSha !== undefined &&
      options.baseHeadSha !== null &&
      options.baseHeadSha !== headSha
    ) {
      const diffRes = yield* runGitReadOnly(canonicalRoot, [
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        `${options.baseHeadSha}..HEAD`,
      ]).pipe(Effect.result);
      if (diffRes._tag === "Failure") return null;
      for (const committedPath of diffRes.success.split("\0")) {
        if (committedPath.length > 0) dirtySet.add(committedPath);
      }
    }

    const ignoredSnapshot = new Map<string, string>();
    const sortedIgnored = [...parsed.ignoredEntries].toSorted();
    for (const ignoredEntry of sortedIgnored) {
      const isDir = ignoredEntry.endsWith("/");
      const fullPath = NodePath.join(canonicalRoot, ignoredEntry);
      const tag = yield* Effect.tryPromise({
        try: () => tagIgnoredEntry(fullPath, isDir),
        catch: () => "unreadable",
      }).pipe(Effect.orElseSucceed(() => "unreadable"));
      ignoredSnapshot.set(ignoredEntry, tag);
      extraTags.push(`ignored:${ignoredEntry}:${tag}`);
    }

    const allDirtyPaths = [...dirtySet].toSorted();
    if (allDirtyPaths.length > MAX_DIGEST_FILES) {
      return {
        headSha,
        statusDigest: null,
        dirtyPaths: allDirtyPaths,
        ignoredSnapshot,
        capped: true,
        hasEscapingSymlink: false,
      } satisfies WorkingTreeInspection;
    }

    let hasEscapingSymlink = false;
    for (const relPath of allDirtyPaths) {
      const escapes = yield* Effect.tryPromise({
        try: () => checkEscapingSymlink(canonicalRoot, NodePath.join(canonicalRoot, relPath)),
        catch: () => true,
      }).pipe(Effect.orElseSucceed(() => true));
      if (escapes) {
        hasEscapingSymlink = true;
        break;
      }
    }
    if (!hasEscapingSymlink) {
      for (const symlinkPath of trackedSymlinkPaths) {
        const escapes = yield* Effect.tryPromise({
          try: () => checkEscapingSymlink(canonicalRoot, NodePath.join(canonicalRoot, symlinkPath)),
          catch: () => true,
        }).pipe(Effect.orElseSucceed(() => true));
        if (escapes) {
          hasEscapingSymlink = true;
          break;
        }
      }
    }
    if (!hasEscapingSymlink) {
      for (const ignoredEntry of sortedIgnored) {
        if (ignoredEntry.endsWith("/")) continue;
        const escapes = yield* Effect.tryPromise({
          try: () =>
            checkEscapingSymlink(canonicalRoot, NodePath.join(canonicalRoot, ignoredEntry)),
          catch: () => true,
        }).pipe(Effect.orElseSucceed(() => true));
        if (escapes) {
          hasEscapingSymlink = true;
          break;
        }
      }
    }

    const statusDigest = yield* computeWorkingTreeDigest(
      canonicalRoot,
      allDirtyPaths.map((path) => ({ path, insertions: 0, deletions: 0 })),
      undefined,
      extraTags,
    );
    return {
      headSha,
      statusDigest,
      dirtyPaths: allDirtyPaths,
      ignoredSnapshot,
      capped: false,
      hasEscapingSymlink,
    } satisfies WorkingTreeInspection;
  });

  const inspectWorkingTreePaths = Effect.fn("WorkspaceIsolation.inspectWorkingTreePaths")(
    function* (effectiveCwd: string | null, options?: { readonly baseHeadSha?: string | null }) {
      if (effectiveCwd === null || effectiveCwd.trim().length === 0) return null;
      const canonicalRoot = yield* resolveCanonicalRoot(effectiveCwd);
      if (canonicalRoot !== null) {
        const hasGitMarker = yield* fileSystem
          .exists(NodePath.join(canonicalRoot, ".git"))
          .pipe(Effect.orElseSucceed(() => false));
        if (hasGitMarker) {
          return yield* inspectRealGitSnapshot(canonicalRoot, options);
        }
      }
      if (typeof gitWorkflow.invalidateLocalStatus === "function") {
        yield* gitWorkflow.invalidateLocalStatus(effectiveCwd).pipe(Effect.ignore);
      }
      const localStatus = yield* gitWorkflow
        .localStatus({ cwd: effectiveCwd })
        .pipe(Effect.orElseSucceed(() => null));
      if (localStatus === null) return null;
      const dirtyPaths = localStatus.workingTree.files.map((file) => file.path);
      if (dirtyPaths.length > MAX_DIGEST_FILES) {
        return {
          headSha: localStatus.headSha ?? null,
          statusDigest: null,
          dirtyPaths,
          ignoredSnapshot: new Map<string, string>(),
          capped: true,
          hasEscapingSymlink: false,
        } satisfies WorkingTreeInspection;
      }
      let hasEscapingSymlink = false;
      if (canonicalRoot !== null) {
        for (const relPath of dirtyPaths) {
          const escapes = yield* Effect.tryPromise({
            try: () => checkEscapingSymlink(canonicalRoot, NodePath.join(canonicalRoot, relPath)),
            catch: () => true,
          }).pipe(Effect.orElseSucceed(() => true));
          if (escapes) {
            hasEscapingSymlink = true;
            break;
          }
        }
      }
      const statusDigest = yield* computeWorkingTreeDigest(
        canonicalRoot,
        localStatus.workingTree.files,
        localStatus.workingTree.filesDigest,
      );
      return {
        headSha: localStatus.headSha ?? null,
        statusDigest,
        dirtyPaths,
        ignoredSnapshot: new Map<string, string>(),
        capped: false,
        hasEscapingSymlink,
      } satisfies WorkingTreeInspection;
    },
  );

  const inspectWorkspaceWithPaths = Effect.fn("WorkspaceIsolation.inspectWorkspaceWithPaths")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly effectiveCwd: string | null;
      readonly peerRoots: ReadonlyMap<ThreadId, string>;
      readonly activeLeases: ReadonlyMap<string, LeaseRow>;
      readonly baseHeadSha?: string | null;
    }) {
      const { threadId, effectiveCwd, peerRoots, activeLeases, baseHeadSha } = input;
      if (effectiveCwd === null || effectiveCwd.trim().length === 0) {
        return {
          info: {
            effectiveCwd: null,
            canonicalRoot: null,
            isIsolatedWorktree: false,
            headSha: null,
            statusDigest: null,
            dirtyFileCount: 0,
            sharedWithThreadIds: [],
            leaseHeldByThreadId: null,
          } satisfies ContinuityWorkspaceInfo,
          dirtyPaths: [] as ReadonlyArray<string>,
          ignoredSnapshot: new Map<string, string>() as ReadonlyMap<string, string>,
          capped: false,
          hasEscapingSymlink: false,
        };
      }

      const canonicalRoot = yield* resolveCanonicalRoot(effectiveCwd);
      const headPath = yield* gitWorkflow.headPath(effectiveCwd);
      const wt = yield* inspectWorkingTreePaths(
        effectiveCwd,
        baseHeadSha === undefined ? undefined : { baseHeadSha },
      );

      const sharedWithThreadIds: Array<ThreadId> = [];
      if (canonicalRoot !== null) {
        for (const [peerId, peerRoot] of peerRoots) {
          if (peerId !== threadId && peerRoot === canonicalRoot) {
            sharedWithThreadIds.push(peerId);
          }
        }
      }
      const activeLease = canonicalRoot === null ? undefined : activeLeases.get(canonicalRoot);

      return {
        info: {
          effectiveCwd,
          canonicalRoot,
          isIsolatedWorktree: isLinkedWorktreeHeadPath(headPath),
          headSha: wt?.headSha ?? null,
          statusDigest: wt?.statusDigest ?? null,
          dirtyFileCount: wt?.dirtyPaths.length ?? 0,
          sharedWithThreadIds,
          leaseHeldByThreadId:
            activeLease === undefined ? null : (activeLease.thread_id as ThreadId),
        } satisfies ContinuityWorkspaceInfo,
        dirtyPaths: wt?.dirtyPaths ?? [],
        ignoredSnapshot: wt?.ignoredSnapshot ?? new Map<string, string>(),
        capped: wt?.capped ?? false,
        hasEscapingSymlink: wt?.hasEscapingSymlink ?? false,
      };
    },
  );

  const inspectWorkspace = Effect.fn("WorkspaceIsolation.inspectWorkspace")(function* (input: {
    readonly threadId: ThreadId;
    readonly effectiveCwd: string | null;
    readonly peerRoots: ReadonlyMap<ThreadId, string>;
    readonly activeLeases: ReadonlyMap<string, LeaseRow>;
  }) {
    const inspected = yield* inspectWorkspaceWithPaths(input);
    return inspected.info;
  });

  const listActiveLeases = Effect.fn("WorkspaceIsolation.listActiveLeases")(function* () {
    const rows = yield* sql<LeaseRow>`
      SELECT
        canonical_root,
        thread_id,
        contract_id,
        generation,
        admitted_run_id,
        acquired_at,
        expires_at,
        released_at
      FROM thread_continuity_workspace_leases
      WHERE released_at IS NULL
    `;
    const map = new Map<string, LeaseRow>();
    for (const row of rows) {
      map.set(row.canonical_root, row);
    }
    return map;
  });

  const acquireWorkspaceLease = Effect.fn("WorkspaceIsolation.acquireWorkspaceLease")(
    function* (input: {
      readonly canonicalRoot: string;
      readonly threadId: ThreadId;
      readonly contractId: string;
      readonly maxExtraMinutes: number;
      readonly nowIso: string;
      readonly expiresAtIso: string;
    }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* sql<LeaseRow>`
            SELECT
              canonical_root,
              thread_id,
              contract_id,
              generation,
              admitted_run_id,
              acquired_at,
              expires_at,
              released_at
            FROM thread_continuity_workspace_leases
            WHERE canonical_root = ${input.canonicalRoot}
          `;
          const existing = existingRows[0];
          if (
            existing !== undefined &&
            existing.released_at === null &&
            existing.expires_at > input.nowIso &&
            existing.thread_id !== input.threadId
          ) {
            return { acquired: false as const, holderThreadId: existing.thread_id as ThreadId };
          }
          const nextGeneration = (existing?.generation ?? 0) + 1;
          yield* sql`
            INSERT INTO thread_continuity_workspace_leases (
              canonical_root,
              thread_id,
              contract_id,
              generation,
              admitted_run_id,
              acquired_at,
              expires_at,
              released_at
            ) VALUES (
              ${input.canonicalRoot},
              ${input.threadId},
              ${input.contractId},
              ${nextGeneration},
              NULL,
              ${input.nowIso},
              ${input.expiresAtIso},
              NULL
            )
            ON CONFLICT(canonical_root) DO UPDATE SET
              thread_id = excluded.thread_id,
              contract_id = excluded.contract_id,
              generation = excluded.generation,
              admitted_run_id = NULL,
              acquired_at = excluded.acquired_at,
              expires_at = excluded.expires_at,
              released_at = NULL
          `;
          return { acquired: true as const, generation: nextGeneration };
        }),
      );
    },
  );

  const bindLeaseRunId = Effect.fn("WorkspaceIsolation.bindLeaseRunId")(function* (input: {
    readonly canonicalRoot: string;
    readonly generation: number;
    readonly admittedRunId: RunId;
  }) {
    yield* sql`
      UPDATE thread_continuity_workspace_leases
      SET admitted_run_id = ${input.admittedRunId}
      WHERE canonical_root = ${input.canonicalRoot}
        AND generation = ${input.generation}
        AND released_at IS NULL
    `;
  });

  const releaseWorkspaceLease = Effect.fn("WorkspaceIsolation.releaseWorkspaceLease")(
    function* (input: {
      readonly canonicalRoot: string;
      readonly generation?: number;
      readonly nowIso: string;
    }) {
      if (input.generation !== undefined) {
        yield* sql`
          UPDATE thread_continuity_workspace_leases
          SET released_at = ${input.nowIso}
          WHERE canonical_root = ${input.canonicalRoot}
            AND generation = ${input.generation}
            AND released_at IS NULL
        `;
        return;
      }
      yield* sql`
        UPDATE thread_continuity_workspace_leases
        SET released_at = ${input.nowIso}
        WHERE canonical_root = ${input.canonicalRoot}
          AND released_at IS NULL
      `;
    },
  );

  const releaseAllThreadLeases = Effect.fn("WorkspaceIsolation.releaseAllThreadLeases")(function* (
    threadId: ThreadId,
    nowIso: string,
  ) {
    yield* sql`
        UPDATE thread_continuity_workspace_leases
        SET released_at = ${nowIso}
        WHERE thread_id = ${threadId}
          AND released_at IS NULL
      `;
  });

  return {
    resolveCanonicalRoot,
    inspectWorkspace,
    inspectWorkspaceWithPaths,
    inspectWorkingTreePaths,
    listActiveLeases,
    acquireWorkspaceLease,
    bindLeaseRunId,
    releaseWorkspaceLease,
    releaseAllThreadLeases,
  };
});
