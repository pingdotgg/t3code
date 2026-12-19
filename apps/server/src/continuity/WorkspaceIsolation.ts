// oxlint-disable effecttsgo/node-builtin-import -- synchronous path joins, SHA-256 digests, and O_NOFOLLOW | O_NONBLOCK bounded reads for base drift detection
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeFsPromises from "node:fs/promises";
import * as NodePath from "node:path";

import type { ContinuityWorkspaceInfo, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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

function hashBytes(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

function hashText(text: string): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function formatStatFallback(info: FileSystem.File.Info): string {
  return `stat:${String(info.size)}:${String(info.mtime)}`;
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
      try: async () => {
        const openFlags =
          NodeFs.constants.O_RDONLY |
          (NodeFs.constants.O_NOFOLLOW ?? 0) |
          (NodeFs.constants.O_NONBLOCK ?? 0);
        const handle = await NodeFsPromises.open(fullPath, openFlags);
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
      },
      catch: () => "unreadable",
    });

  const computeWorkingTreeDigest = Effect.fn("WorkspaceIsolation.computeWorkingTreeDigest")(
    function* (
      canonicalRoot: string | null,
      files: ReadonlyArray<{
        readonly path: string;
        readonly insertions: number;
        readonly deletions: number;
      }>,
      filesDigest?: string,
    ) {
      if ((files.length === 0 || canonicalRoot === null) && filesDigest && filesDigest.length > 0) {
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
        let contentTag = "no-root";
        if (canonicalRoot !== null) {
          const fullPath = NodePath.join(canonicalRoot, file.path);
          contentTag = yield* fileSystem.lstat(fullPath).pipe(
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
        }
        parts.push(`${file.path}:${file.insertions}:${file.deletions}:${contentTag}`);
      }
      if (sorted.length > MAX_DIGEST_FILES) {
        parts.push(`truncated:${sorted.length}`);
      }
      return NodeCrypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
    },
  );

  const inspectWorkingTreePaths = Effect.fn("WorkspaceIsolation.inspectWorkingTreePaths")(
    function* (effectiveCwd: string | null) {
      if (effectiveCwd === null || effectiveCwd.trim().length === 0) return null;
      const canonicalRoot = yield* resolveCanonicalRoot(effectiveCwd);
      const localStatus = yield* gitWorkflow
        .localStatus({ cwd: effectiveCwd })
        .pipe(Effect.orElseSucceed(() => null));
      if (localStatus === null) return null;
      const statusDigest = yield* computeWorkingTreeDigest(
        canonicalRoot,
        localStatus.workingTree.files,
        localStatus.workingTree.filesDigest,
      );
      return {
        headSha: localStatus.headSha ?? null,
        statusDigest,
        dirtyPaths: localStatus.workingTree.files.map((file) => file.path),
      };
    },
  );

  const inspectWorkspaceWithPaths = Effect.fn("WorkspaceIsolation.inspectWorkspaceWithPaths")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly effectiveCwd: string | null;
      readonly peerRoots: ReadonlyMap<ThreadId, string>;
      readonly activeLeases: ReadonlyMap<string, LeaseRow>;
    }) {
      const { threadId, effectiveCwd, peerRoots, activeLeases } = input;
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
        };
      }

      const canonicalRoot = yield* resolveCanonicalRoot(effectiveCwd);
      const headPath = yield* gitWorkflow.headPath(effectiveCwd);
      const localStatus = yield* gitWorkflow
        .localStatus({ cwd: effectiveCwd })
        .pipe(Effect.orElseSucceed(() => null));

      const sharedWithThreadIds: Array<ThreadId> = [];
      if (canonicalRoot !== null) {
        for (const [peerId, peerRoot] of peerRoots) {
          if (peerId !== threadId && peerRoot === canonicalRoot) {
            sharedWithThreadIds.push(peerId);
          }
        }
      }
      const activeLease = canonicalRoot === null ? undefined : activeLeases.get(canonicalRoot);

      const statusDigest =
        localStatus === null
          ? null
          : yield* computeWorkingTreeDigest(
              canonicalRoot,
              localStatus.workingTree.files,
              localStatus.workingTree.filesDigest,
            );

      return {
        info: {
          effectiveCwd,
          canonicalRoot,
          isIsolatedWorktree: isLinkedWorktreeHeadPath(headPath),
          headSha: localStatus?.headSha ?? null,
          statusDigest,
          dirtyFileCount:
            localStatus?.workingTree.fileCount ?? localStatus?.workingTree.files.length ?? 0,
          sharedWithThreadIds,
          leaseHeldByThreadId:
            activeLease === undefined ? null : (activeLease.thread_id as ThreadId),
        } satisfies ContinuityWorkspaceInfo,
        dirtyPaths: localStatus?.workingTree.files.map((file) => file.path) ?? [],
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
