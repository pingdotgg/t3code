// oxlint-disable effecttsgo/node-builtin-import -- archive staging, Git worktrees and tar packing use Node APIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Tar from "tar";

import {
  ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";

export class RemoteArchiveBundleError extends Schema.TaggedError<RemoteArchiveBundleError>()(
  "RemoteArchiveBundleError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

const fail = (reason: string, cause?: unknown) =>
  new RemoteArchiveBundleError({ reason, ...(cause === undefined ? {} : { cause }) });

const isBundleError = Schema.is(RemoteArchiveBundleError);

export interface RemoteArchiveManifest {
  readonly formatVersion: 1;
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly exportedAt: string;
  readonly worktree: {
    readonly path: string;
    readonly included: boolean;
    readonly gitCommonDir?: string | null | undefined;
  } | null;
  readonly attachments: ReadonlyArray<string>;
  readonly providerLogs: ReadonlyArray<string>;
  readonly tables: ReadonlyArray<{ readonly name: string; readonly rowCount: number }>;
  readonly events: { readonly rowCount: number; readonly maxSequence: number } | null;
}

export interface EncodedTable {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<unknown>>;
}

export interface EncodedThreadData {
  readonly tables: ReadonlyArray<EncodedTable>;
  readonly events: {
    readonly columns: ReadonlyArray<string>;
    readonly rows: ReadonlyArray<ReadonlyArray<unknown>>;
    readonly maxSequence: number;
  } | null;
}

export interface CreatedBundle {
  readonly bundlePath: string;
  readonly checksum: string;
  readonly sizeBytes: number;
  readonly manifest: RemoteArchiveManifest;
  readonly data: EncodedThreadData;
  readonly worktreeChecksum: string | null;
}

// Thread-owned rows only. Schedules, home widgets, workflows, feedback, notices, outbox rows and
// trigger-maintained count/index tables are independently managed and must stay local.
const THREAD_OWNED_TABLES = new Set([
  "orchestration_v2_events",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_run_attempts",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_provider_sessions",
  "orchestration_v2_projection_provider_threads",
  "orchestration_v2_projection_provider_turns",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_checkpoint_scopes",
  "orchestration_v2_projection_checkpoints",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_context_transfers",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_provider_session_bindings",
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_legacy_imports",
  "orchestration_v2_thread_launch_workflows",
  "mcp_app_model_context",
  "checkpoint_diff_blobs",
  "provider_session_runtime",
  "pending_settle_scripts",
]);

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

async function runGit(args: ReadonlyArray<string>, cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    ...(cwd === undefined ? {} : { cwd }),
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return String(stdout).trim();
}

async function resolveGitWorktreeCommonDir(worktreePath: string): Promise<string | null> {
  try {
    if ((await runGit(["-C", worktreePath, "rev-parse", "--is-inside-work-tree"])) !== "true") {
      return null;
    }
    const gitDir = NodePath.resolve(
      worktreePath,
      await runGit(["-C", worktreePath, "rev-parse", "--git-dir"]),
    );
    const commonDir = NodePath.resolve(
      worktreePath,
      await runGit(["-C", worktreePath, "rev-parse", "--git-common-dir"]),
    );
    return gitDir === commonDir ? null : commonDir;
  } catch {
    return null;
  }
}

const lockGitWorktree = (commonDir: string, worktreePath: string) =>
  runGit([
    "--git-dir",
    commonDir,
    "worktree",
    "lock",
    "--reason",
    "T3 Code remote archive",
    worktreePath,
  ]);

const unlockGitWorktree = async (commonDir: string, worktreePath: string) => {
  try {
    await runGit(["--git-dir", commonDir, "worktree", "unlock", worktreePath]);
  } catch (cause) {
    if (!/not locked/i.test(cause instanceof Error ? cause.message : String(cause))) throw cause;
  }
};

const removeLocalPaths = async (paths: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  const remaining: Array<string> = [];
  for (const path of paths) {
    try {
      await NodeFSP.rm(path, { recursive: true, force: true });
    } catch {
      remaining.push(path);
    }
  }
  return remaining;
};

export function localCleanupPaths(input: {
  readonly manifest: RemoteArchiveManifest;
  readonly attachmentsDir: string;
  readonly providerLogsDir: string;
}): ReadonlyArray<string> {
  const { manifest, attachmentsDir, providerLogsDir } = input;
  return [
    ...manifest.attachments.map((name) => NodePath.join(attachmentsDir, name)),
    ...manifest.providerLogs.map((name) => NodePath.join(providerLogsDir, name)),
    ...(manifest.worktree?.included === true ? [manifest.worktree.path] : []),
  ];
}

export { removeLocalPaths };

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const encodeValue = (value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return { $t3bigint: value.toString() };
  if (value instanceof Uint8Array) {
    return { $t3blob: Buffer.from(value).toString("base64") };
  }
  return { $t3text: String(value) };
};

const decodeValue = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.$t3blob === "string") return Buffer.from(record.$t3blob, "base64");
  if (typeof record.$t3bigint === "string") return BigInt(record.$t3bigint);
  if (typeof record.$t3text === "string") return record.$t3text;
  return null;
};

export async function checksumFile(filePath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const handle = await NodeFSP.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

const providerLogSegment = (threadId: string): string => {
  const normalized = toSafeThreadAttachmentSegment(threadId);
  if (normalized === null) return "unknown";
  if (threadId.length <= ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS) return normalized;
  const hash = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 16);
  return `${normalized}-${hash}`;
};

async function readDirectorySafe(directory: string): Promise<ReadonlyArray<string>> {
  try {
    return await NodeFSP.readdir(directory);
  } catch {
    return [];
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await NodeFSP.stat(path);
    return true;
  } catch {
    return false;
  }
}

export const createBundle = Effect.fn("RemoteArchiveBundle.createBundle")(function* (input: {
  readonly sql: SqlClient.SqlClient;
  readonly thread: OrchestrationV2AppThread;
  readonly workDir: string;
  readonly attachmentsDir: string;
  readonly providerLogsDir: string;
  readonly includeWorktree: boolean;
}) {
  const { sql, thread, workDir, attachmentsDir, providerLogsDir, includeWorktree } = input;
  const threadId = thread.id;
  const stageDir = NodePath.join(workDir, "stage");
  const exportedAt = DateTime.formatIso(yield* DateTime.now);

  const tables: Array<{ name: string; rowCount: number }> = [];
  const encodedTables: EncodedTable[] = [];
  let events: EncodedThreadData["events"] = null;
  const tableRows = yield* sql
    .unsafe<{ readonly name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .pipe(Effect.mapError((cause) => fail("Could not read the database schema.", cause)));
  for (const { name } of tableRows) {
    if (name !== "orchestration_events" && !THREAD_OWNED_TABLES.has(name)) continue;
    const info = yield* sql
      .unsafe<{ readonly name: string }>(`PRAGMA table_info(${quoteIdent(name)})`)
      .pipe(Effect.mapError((cause) => fail(`Could not read the ${name} schema.`, cause)));
    const columns = info.map((column) => column.name);
    if (name === "orchestration_events") {
      const rows = yield* sql
        .unsafe<Record<string, unknown>>(
          `SELECT ${columns.map(quoteIdent).join(", ")} FROM ${quoteIdent(name)}
           WHERE aggregate_kind = 'thread' AND stream_id = ? ORDER BY sequence`,
          [threadId],
        )
        .pipe(Effect.mapError((cause) => fail("Could not export events.", cause)));
      if (rows.length === 0) continue;
      const encodedRows = rows.map((row) => columns.map((column) => encodeValue(row[column])));
      const maxSequence = rows.reduce((max, row) => {
        const value = Number(row.sequence ?? 0);
        return Number.isFinite(value) ? Math.max(max, value) : max;
      }, 0);
      events = { columns, rows: encodedRows, maxSequence };
      tables.push({ name, rowCount: rows.length });
      continue;
    }
    if (!columns.includes("thread_id")) continue;
    const rows = yield* sql
      .unsafe<Record<string, unknown>>(
        `SELECT ${columns.map(quoteIdent).join(", ")} FROM ${quoteIdent(name)} WHERE "thread_id" = ?`,
        [threadId],
      )
      .pipe(Effect.mapError((cause) => fail(`Could not export ${name}.`, cause)));
    if (rows.length === 0) continue;
    encodedTables.push({
      name,
      columns,
      rows: rows.map((row) => columns.map((column) => encodeValue(row[column]))),
    });
    tables.push({ name, rowCount: rows.length });
  }

  const data: EncodedThreadData = { tables: encodedTables, events };
  const worktreePath = thread.worktreePath;

  return yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(stageDir, { recursive: true });
      const attachments: Array<string> = [];
      const attachmentPrefix = toSafeThreadAttachmentSegment(threadId);
      if (attachmentPrefix !== null) {
        const names = await readDirectorySafe(attachmentsDir);
        for (const name of names.filter((entry) => entry.startsWith(`${attachmentPrefix}-`))) {
          try {
            await NodeFSP.mkdir(NodePath.join(stageDir, "files", "attachments"), {
              recursive: true,
            });
            await NodeFSP.copyFile(
              NodePath.join(attachmentsDir, name),
              NodePath.join(stageDir, "files", "attachments", name),
            );
            attachments.push(name);
          } catch {
            // A transient sidecar can disappear while archiving; it is a cache, not source data.
          }
        }
      }

      const providerLogs: Array<string> = [];
      const logPrefix = `events.${providerLogSegment(threadId)}.log`;
      const logNames = (await readDirectorySafe(providerLogsDir))
        .filter((name) => name === logPrefix || name.startsWith(`${logPrefix}.`))
        .sort();
      for (const name of logNames) {
        try {
          await NodeFSP.mkdir(NodePath.join(stageDir, "files", "provider-logs"), {
            recursive: true,
          });
          await NodeFSP.copyFile(
            NodePath.join(providerLogsDir, name),
            NodePath.join(stageDir, "files", "provider-logs", name),
          );
          providerLogs.push(name);
        } catch {
          // A rotated log can disappear while archiving.
        }
      }

      let worktree: RemoteArchiveManifest["worktree"] = null;
      let worktreeChecksum: string | null = null;
      if (worktreePath !== null) {
        const include = includeWorktree && (await pathExists(worktreePath));
        const gitCommonDir = include ? await resolveGitWorktreeCommonDir(worktreePath) : null;
        worktree = { path: worktreePath, included: include, gitCommonDir };
        if (include) {
          const worktreeTarPath = NodePath.join(stageDir, "worktree.tar");
          await Tar.create(
            {
              cwd: worktreePath,
              file: worktreeTarPath,
              portable: true,
              strict: true,
            },
            ["."],
          );
          worktreeChecksum = await checksumFile(worktreeTarPath);
        }
      }

      const manifest: RemoteArchiveManifest = {
        formatVersion: 1,
        threadId,
        projectId: thread.projectId,
        title: thread.title,
        archivedAt: thread.archivedAt === null ? null : DateTime.formatIso(thread.archivedAt),
        exportedAt,
        worktree,
        attachments,
        providerLogs,
        tables,
        events:
          events === null
            ? null
            : { rowCount: events.rows.length, maxSequence: events.maxSequence },
      };
      await NodeFSP.writeFile(
        NodePath.join(stageDir, "manifest.json"),
        encodeManifestJson(manifest),
      );
      await NodeFSP.writeFile(NodePath.join(stageDir, "db.json"), encodeDataJson(data));

      const bundlePath = NodePath.join(workDir, "archive.t3archive");
      const entries = ["manifest.json", "db.json"];
      if (attachments.length > 0) entries.push("files/attachments");
      if (providerLogs.length > 0) entries.push("files/provider-logs");
      if (worktree?.included === true) entries.push("worktree.tar");
      await Tar.create(
        { cwd: stageDir, file: bundlePath, gzip: true, portable: true, strict: true },
        entries,
      );
      const [stat, checksum] = await Promise.all([
        NodeFSP.stat(bundlePath),
        checksumFile(bundlePath),
      ]);
      await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      return {
        bundlePath,
        checksum,
        sizeBytes: stat.size,
        manifest,
        data,
        worktreeChecksum,
      } satisfies CreatedBundle;
    },
    catch: (cause) => fail("Could not create the archive bundle.", cause),
  });
});

export const worktreeArchiveChecksum = Effect.fn("RemoteArchiveBundle.worktreeArchiveChecksum")(
  function* (input: { readonly worktreePath: string; readonly workDir: string }) {
    const tarPath = NodePath.join(input.workDir, `worktree-verify-${NodeCrypto.randomUUID()}.tar`);
    return yield* Effect.tryPromise({
      try: async () => {
        await Tar.create({ cwd: input.worktreePath, file: tarPath, portable: true, strict: true }, [
          ".",
        ]);
        return await checksumFile(tarPath);
      },
      catch: (cause) => fail("Could not verify the archive worktree.", cause),
    }).pipe(
      Effect.ensuring(
        Effect.promise(() => NodeFSP.rm(tarPath, { force: true }).catch(() => undefined)),
      ),
    );
  },
);

export interface ExtractedBundle {
  readonly extractDir: string;
  readonly manifest: RemoteArchiveManifest;
  readonly data: EncodedThreadData;
  readonly worktreeTarPath: string | null;
}

const manifestSchema = Schema.Struct({
  formatVersion: Schema.Literal(1),
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
  exportedAt: Schema.String,
  worktree: Schema.NullOr(
    Schema.Struct({
      path: Schema.String,
      included: Schema.Boolean,
      gitCommonDir: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  attachments: Schema.Array(Schema.String),
  providerLogs: Schema.Array(Schema.String),
  tables: Schema.Array(Schema.Struct({ name: Schema.String, rowCount: Schema.Number })),
  events: Schema.NullOr(Schema.Struct({ rowCount: Schema.Number, maxSequence: Schema.Number })),
});
const dataSchema = Schema.Struct({
  tables: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      columns: Schema.Array(Schema.String),
      rows: Schema.Array(Schema.Array(Schema.Unknown)),
    }),
  ),
  events: Schema.NullOr(
    Schema.Struct({
      columns: Schema.Array(Schema.String),
      rows: Schema.Array(Schema.Array(Schema.Unknown)),
      maxSequence: Schema.Number,
    }),
  ),
});
const encodeManifestJson = Schema.encodeSync(Schema.fromJsonString(manifestSchema));
const encodeDataJson = Schema.encodeSync(Schema.fromJsonString(dataSchema));
const decodeManifestJson = Schema.decodeEffect(Schema.fromJsonString(manifestSchema));
const decodeDataJson = Schema.decodeEffect(Schema.fromJsonString(dataSchema));

export const extractBundle = Effect.fn("RemoteArchiveBundle.extractBundle")(function* (input: {
  readonly bundlePath: string;
  readonly workDir: string;
  readonly threadId: string;
}) {
  const { bundlePath, workDir, threadId } = input;
  const extractDir = NodePath.join(workDir, "extracted");
  let refused = false;
  yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(extractDir, { recursive: true });
      await Tar.extract({
        cwd: extractDir,
        file: bundlePath,
        strict: true,
        preserveOwner: false,
        filter: (name, entry) => {
          const normalized = name.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
          if (normalized === "" || normalized === ".") return false;
          if (normalized.split("/").some((part) => part === ".." || part === "")) {
            refused = true;
            return false;
          }
          if (!("type" in entry)) {
            refused = true;
            return false;
          }
          if (!["File", "Directory", "SymbolicLink"].includes(entry.type)) {
            refused = true;
            return false;
          }
          return true;
        },
      });
    },
    catch: (cause) => fail("Could not extract the archive bundle.", cause),
  });
  if (refused) return yield* fail("The archive bundle contains an unsafe entry.");
  const manifestText = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(NodePath.join(extractDir, "manifest.json"), "utf8"),
    catch: (cause) => fail("The archive manifest is missing.", cause),
  });
  const manifest = yield* decodeManifestJson(manifestText).pipe(
    Effect.mapError((cause) => fail("The archive manifest is invalid.", cause)),
  );
  if (manifest.threadId !== threadId) {
    return yield* fail("The archive bundle belongs to a different thread.");
  }
  const dataText = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(NodePath.join(extractDir, "db.json"), "utf8"),
    catch: (cause) => fail("The archive database payload is missing.", cause),
  });
  const data = yield* decodeDataJson(dataText).pipe(
    Effect.mapError((cause) => fail("The archive database payload is invalid.", cause)),
  );
  const worktreeTarPath = manifest.worktree?.included
    ? NodePath.join(extractDir, "worktree.tar")
    : null;
  return { extractDir, manifest, data, worktreeTarPath } satisfies ExtractedBundle;
});

export const deleteThreadLocalData = Effect.fn("RemoteArchiveBundle.deleteThreadLocalData")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly manifest: RemoteArchiveManifest;
    readonly data: EncodedThreadData;
    readonly attachmentsDir: string;
    readonly providerLogsDir: string;
    readonly beforeCommit?: Effect.Effect<void, import("effect/sql/SqlError").SqlError>;
  }) {
    const { sql, manifest, data, attachmentsDir, providerLogsDir, beforeCommit } = input;
    const worktree = manifest.worktree;
    const gc = worktree?.included === true ? worktree.gitCommonDir : null;
    const lockWorktree = worktree?.included === true && typeof gc === "string" && gc.length > 0;
    if (lockWorktree) {
      yield* Effect.tryPromise({
        try: () => lockGitWorktree(gc, worktree.path),
        catch: (cause) => fail("Could not lock the worktree before removing it.", cause),
      });
    }
    const unlockBestEffort = lockWorktree
      ? Effect.promise(() => unlockGitWorktree(gc, worktree.path).catch(() => undefined))
      : Effect.void;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const table of data.tables) {
            if (!THREAD_OWNED_TABLES.has(table.name)) continue;
            yield* sql.unsafe(`DELETE FROM ${quoteIdent(table.name)} WHERE "thread_id" = ?`, [
              manifest.threadId,
            ]);
          }
          if (data.events !== null) {
            yield* sql.unsafe(
              `DELETE FROM orchestration_events
               WHERE aggregate_kind = 'thread' AND stream_id = ? AND sequence <= ?`,
              [manifest.threadId, data.events.maxSequence],
            );
          }
          const current = yield* sql
            .unsafe<{ readonly deleted_at: string | null }>(
              `SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
              [manifest.threadId],
            )
            .pipe(Effect.mapError((cause) => fail("Could not check the thread.", cause)));
          if (current.length === 0 || current[0]?.deleted_at !== null) {
            return yield* fail("The thread was deleted before it could be offloaded.");
          }
          if (beforeCommit !== undefined) yield* beforeCommit;
        }),
      )
      .pipe(
        Effect.catch((cause) =>
          unlockBestEffort.pipe(
            Effect.andThen(
              Effect.fail(
                isBundleError(cause) ? cause : fail("Could not remove local thread rows.", cause),
              ),
            ),
          ),
        ),
      );
    const remainingCleanupPaths = yield* Effect.promise(() =>
      removeLocalPaths(localCleanupPaths({ manifest, attachmentsDir, providerLogsDir })),
    );
    return { remainingCleanupPaths } as const;
  },
);

export const restoreThreadLocalData = Effect.fn("RemoteArchiveBundle.restoreThreadLocalData")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly extracted: ExtractedBundle;
    readonly attachmentsDir: string;
    readonly providerLogsDir: string;
    readonly beforeCommit?: Effect.Effect<void, import("effect/sql/SqlError").SqlError>;
  }) {
    const { sql, extracted, attachmentsDir, providerLogsDir, beforeCommit } = input;
    const { extractDir, manifest, data, worktreeTarPath } = extracted;
    const restoredFiles: Array<string> = [];
    let restoredWorktreePath: string | null = null;
    yield* Effect.tryPromise({
      try: async () => {
        try {
          for (const name of manifest.attachments) {
            const source = NodePath.join(extractDir, "files", "attachments", name);
            const destination = NodePath.join(attachmentsDir, name);
            await NodeFSP.mkdir(attachmentsDir, { recursive: true });
            await NodeFSP.copyFile(source, destination);
            restoredFiles.push(destination);
          }
          for (const name of manifest.providerLogs) {
            const source = NodePath.join(extractDir, "files", "provider-logs", name);
            const destination = NodePath.join(providerLogsDir, name);
            await NodeFSP.mkdir(providerLogsDir, { recursive: true });
            await NodeFSP.copyFile(source, destination);
            restoredFiles.push(destination);
          }
          if (worktreeTarPath !== null && manifest.worktree?.included === true) {
            const targetPath = manifest.worktree.path;
            if (await pathExists(targetPath)) {
              throw new Error("The worktree path already exists.");
            }
            const extractionTemp = `${targetPath}.restore-${NodeCrypto.randomUUID()}`;
            await NodeFSP.mkdir(extractionTemp, { recursive: true });
            try {
              await Tar.extract({
                cwd: extractionTemp,
                file: worktreeTarPath,
                strict: true,
                preserveOwner: false,
              });
            } catch (cause) {
              await NodeFSP.rm(extractionTemp, { recursive: true, force: true }).catch(
                () => undefined,
              );
              throw cause;
            }
            await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
            await NodeFSP.rename(extractionTemp, targetPath);
            restoredWorktreePath = targetPath;
            const gitCommonDir = manifest.worktree.gitCommonDir;
            if (typeof gitCommonDir === "string" && gitCommonDir.length > 0) {
              const inside = await runGit(["-C", targetPath, "rev-parse", "--is-inside-work-tree"]);
              if (inside !== "true") {
                throw new Error("The restored worktree is not registered with Git.");
              }
              await unlockGitWorktree(gitCommonDir, targetPath);
            }
          }
        } catch (cause) {
          for (const file of restoredFiles) {
            await NodeFSP.rm(file, { force: true }).catch(() => undefined);
          }
          if (restoredWorktreePath !== null) {
            await NodeFSP.rm(restoredWorktreePath, { recursive: true, force: true }).catch(
              () => undefined,
            );
          }
          throw cause;
        }
      },
      catch: (cause) => fail("Could not restore local thread files.", cause),
    });

    const cleanupRestored = () =>
      Effect.promise(async () => {
        for (const file of restoredFiles) {
          await NodeFSP.rm(file, { force: true }).catch(() => undefined);
        }
        if (restoredWorktreePath !== null) {
          await NodeFSP.rm(restoredWorktreePath, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
      });
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const table of data.tables) {
            if (!THREAD_OWNED_TABLES.has(table.name)) continue;
            if (table.rows.length === 0) continue;
            const placeholders = table.columns.map(() => "?").join(", ");
            const statement = `INSERT OR REPLACE INTO ${quoteIdent(table.name)} (${table.columns
              .map(quoteIdent)
              .join(", ")}) VALUES (${placeholders})`;
            for (const row of table.rows) {
              yield* sql.unsafe(statement, row.map(decodeValue));
            }
          }
          if (data.events !== null && data.events.rows.length > 0) {
            const placeholders = data.events.columns.map(() => "?").join(", ");
            const statement = `INSERT OR REPLACE INTO orchestration_events (${data.events.columns
              .map(quoteIdent)
              .join(", ")}) VALUES (${placeholders})`;
            for (const row of data.events.rows) {
              yield* sql.unsafe(statement, row.map(decodeValue));
            }
          }
          if (beforeCommit !== undefined) yield* beforeCommit;
        }),
      )
      .pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          cleanupRestored().pipe(
            Effect.andThen(Effect.fail(fail("Could not restore local thread rows.", cause))),
          ),
        ),
      );
  },
);

export function removeBundleWorkDir(workDir: string): Effect.Effect<void> {
  return Effect.promise(() =>
    NodeFSP.rm(workDir, { recursive: true, force: true }).catch(() => undefined),
  );
}
