// @effect-diagnostics nodeBuiltinImport:off - Reads a tiny JSON boot seed cache (with read-only SQLite fallback) during window creation to accelerate cold-start draft rendering.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { EnvironmentId, OrchestrationProjectShell } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_BOOT_PRIMARY_SHELL_SEED_PROJECTS = 32;
// Keep the one-shot preload IPC boot seed compact.
const MAX_BOOT_PRIMARY_SHELL_SEED_BYTES = 12_000;
const BOOT_PRIMARY_SHELL_CACHE_FILENAME = "boot-shell-seed.json";

const BootPrimaryShellSchema = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  environmentLabel: Schema.optionalKey(Schema.String),
  projects: Schema.Array(OrchestrationProjectShell),
});

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectShell = Schema.decodeUnknownOption(OrchestrationProjectShell);
const decodeBootPrimaryShellJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(BootPrimaryShellSchema),
);
const encodeBootPrimaryShellJson = Schema.encodeSync(Schema.fromJsonString(BootPrimaryShellSchema));

interface RawProjectRow {
  readonly projectId?: unknown;
  readonly title?: unknown;
  readonly hasCustomTitle?: unknown;
  readonly workspaceRoot?: unknown;
  readonly defaultModelSelection?: unknown;
  readonly defaultThreadEnvMode?: unknown;
  readonly autoPull?: unknown;
  readonly faviconPath?: unknown;
  readonly projectIcon?: unknown;
  readonly scripts?: unknown;
  readonly trackedFolders?: unknown;
  readonly pinnedAt?: unknown;
  readonly archivedAt?: unknown;
  readonly createdAt?: unknown;
  readonly updatedAt?: unknown;
}

const REQUIRED_PROJECT_COLUMNS = [
  "project_id",
  "title",
  "workspace_root",
  "default_model_selection_json",
  "scripts_json",
  "created_at",
  "updated_at",
  "deleted_at",
] as const;

function parseJsonOr(raw: unknown, fallback: unknown): unknown {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function nonEmptyStringOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function decodeProjectRow(row: RawProjectRow): OrchestrationProjectShell | null {
  const baseCandidate: Record<string, unknown> = {
    id: row.projectId,
    title: row.title,
    hasCustomTitle: row.hasCustomTitle === 1 || row.hasCustomTitle === true,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: parseJsonOr(row.defaultModelSelection, null),
    defaultThreadEnvMode:
      typeof row.defaultThreadEnvMode === "string" ? row.defaultThreadEnvMode : null,
    autoPull: row.autoPull === 1 || row.autoPull === true,
    faviconPath: nonEmptyStringOrNull(row.faviconPath),
    projectIcon: parseJsonOr(row.projectIcon, null),
    scripts: parseJsonOr(row.scripts, []),
    pinnedAt: typeof row.pinnedAt === "string" ? row.pinnedAt : null,
    archivedAt: typeof row.archivedAt === "string" ? row.archivedAt : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (typeof row.trackedFolders === "string" && row.trackedFolders.length > 0) {
    baseCandidate.trackedFolders = parseJsonOr(row.trackedFolders, []);
  }
  const decoded = decodeProjectShell(baseCandidate);
  if (Option.isSome(decoded)) return decoded.value;
  // Retry with legacy nullable defaults cleared so a single stale field does not drop the project.
  const { trackedFolders: _trackedFolders, ...baseWithoutTrackedFolders } = baseCandidate;
  const fallbackDecoded = decodeProjectShell({
    ...baseWithoutTrackedFolders,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
  });
  return Option.getOrNull(fallbackDecoded);
}

interface SeedSnapshotResult {
  readonly cacheJson: string;
  readonly seedJson: string | undefined;
}

function readDefaultEnvironmentLabel(): string | undefined {
  const override = nonEmptyStringOrNull(process.env.T3CODE_ENVIRONMENT_LABEL);
  if (override !== null) return override;
  try {
    return nonEmptyStringOrNull(NodeOS.hostname()) ?? undefined;
  } catch {
    return undefined;
  }
}

function encodeBootSeed(input: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | undefined;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
}): string {
  return encodeBootPrimaryShellJson({
    version: 1,
    environmentId: input.environmentId,
    ...(input.environmentLabel === undefined ? {} : { environmentLabel: input.environmentLabel }),
    projects: [...input.projects],
  });
}

function encodeEmptyBootSeed(
  environmentId: EnvironmentId,
  environmentLabel: string | undefined,
): SeedSnapshotResult | undefined {
  const withLabel = encodeBootSeed({ environmentId, environmentLabel, projects: [] });
  if (Buffer.byteLength(withLabel, "utf8") <= MAX_BOOT_PRIMARY_SHELL_SEED_BYTES) {
    return { cacheJson: withLabel, seedJson: withLabel };
  }
  const withoutLabel = encodeBootSeed({
    environmentId,
    environmentLabel: undefined,
    projects: [],
  });
  return Buffer.byteLength(withoutLabel, "utf8") <= MAX_BOOT_PRIMARY_SHELL_SEED_BYTES
    ? { cacheJson: withoutLabel, seedJson: withoutLabel }
    : undefined;
}

function parseCachedBootPrimaryShellSeed(raw: string): {
  readonly valid: boolean;
  readonly seedJson: string | undefined;
} {
  if (raw.length === 0 || Buffer.byteLength(raw, "utf8") > MAX_BOOT_PRIMARY_SHELL_SEED_BYTES) {
    return { valid: false, seedJson: undefined };
  }
  const decoded = decodeBootPrimaryShellJson(raw);
  if (Option.isNone(decoded)) {
    return { valid: false, seedJson: undefined };
  }
  return {
    valid: true,
    seedJson: raw,
  };
}

function readBootPrimaryShellSeedFromSqlite(stateDir: string): SeedSnapshotResult | undefined {
  try {
    const environmentIdPath = NodePath.join(stateDir, "environment-id");
    const dbPath = NodePath.join(stateDir, "statev2.sqlite");
    if (!NodeFS.existsSync(environmentIdPath)) {
      return undefined;
    }
    const environmentId = decodeEnvironmentId(
      NodeFS.readFileSync(environmentIdPath, "utf8").trim(),
    );
    if (Option.isNone(environmentId)) {
      return undefined;
    }
    const environmentLabel = readDefaultEnvironmentLabel();
    if (!NodeFS.existsSync(dbPath)) {
      return encodeEmptyBootSeed(environmentId.value, environmentLabel);
    }

    let rows: ReadonlyArray<RawProjectRow>;
    try {
      const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 10; PRAGMA query_only = ON;");
        const columnRows = db
          .prepare("SELECT name FROM pragma_table_info('projection_projects')")
          .all() as ReadonlyArray<{ readonly name?: unknown }>;
        const columns = new Set(
          columnRows.flatMap((entry) => (typeof entry.name === "string" ? [entry.name] : [])),
        );
        if (!REQUIRED_PROJECT_COLUMNS.every((column) => columns.has(column))) {
          return encodeEmptyBootSeed(environmentId.value, environmentLabel);
        }
        const optionalColumn = (column: string, alias: string, fallbackSql: string) =>
          columns.has(column) ? `${column} AS "${alias}"` : `${fallbackSql} AS "${alias}"`;
        const orderBy = columns.has("archived_at")
          ? "(archived_at IS NOT NULL) ASC, updated_at DESC, project_id ASC"
          : "updated_at DESC, project_id ASC";
        const query = `
          SELECT
            project_id AS "projectId",
            title,
            ${optionalColumn("has_custom_title", "hasCustomTitle", "0")},
            workspace_root AS "workspaceRoot",
            default_model_selection_json AS "defaultModelSelection",
            ${optionalColumn("default_thread_env_mode", "defaultThreadEnvMode", "NULL")},
            ${optionalColumn("auto_pull", "autoPull", "0")},
            ${optionalColumn("favicon_path", "faviconPath", "NULL")},
            ${optionalColumn("project_icon_json", "projectIcon", "NULL")},
            scripts_json AS "scripts",
            ${optionalColumn("tracked_folders_json", "trackedFolders", "NULL")},
            ${optionalColumn("pinned_at", "pinnedAt", "NULL")},
            ${optionalColumn("archived_at", "archivedAt", "NULL")},
            created_at AS "createdAt",
            updated_at AS "updatedAt"
          FROM projection_projects
          WHERE deleted_at IS NULL
          ORDER BY ${orderBy}
          LIMIT ${MAX_BOOT_PRIMARY_SHELL_SEED_PROJECTS}
        `;
        rows = db.prepare(query).all() as ReadonlyArray<RawProjectRow>;
      } finally {
        db.close();
      }
    } catch {
      return undefined;
    }

    const projects: OrchestrationProjectShell[] = [];
    for (const row of rows) {
      const decoded = decodeProjectRow(row);
      if (decoded !== null) {
        projects.push(decoded);
      }
    }
    if (projects.length === 0) {
      return encodeEmptyBootSeed(environmentId.value, environmentLabel);
    }

    let count = projects.length;
    while (count > 0) {
      const encoded = encodeBootSeed({
        environmentId: environmentId.value,
        environmentLabel,
        projects: projects.slice(0, count),
      });
      if (Buffer.byteLength(encoded, "utf8") <= MAX_BOOT_PRIMARY_SHELL_SEED_BYTES) {
        return { cacheJson: encoded, seedJson: encoded };
      }
      count = count === 1 ? 0 : Math.max(1, Math.floor(count / 2));
    }
    return encodeEmptyBootSeed(environmentId.value, environmentLabel);
  } catch {
    return undefined;
  }
}

async function writeBootPrimaryShellSeedCacheAsync(
  stateDir: string,
  cacheJson: string,
): Promise<void> {
  const cachePath = NodePath.join(stateDir, BOOT_PRIMARY_SHELL_CACHE_FILENAME);
  const tempPath = `${cachePath}.${process.pid}.tmp`;
  try {
    const existing = await NodeFSP.readFile(cachePath, "utf8").catch(() => null);
    if (existing === cacheJson) return;
    await NodeFSP.writeFile(tempPath, cacheJson, "utf8");
    await NodeFSP.rename(tempPath, cachePath);
  } catch {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function writeBootPrimaryShellSeedCacheSync(stateDir: string, cacheJson: string): void {
  const cachePath = NodePath.join(stateDir, BOOT_PRIMARY_SHELL_CACHE_FILENAME);
  const tempPath = `${cachePath}.${process.pid}.tmp`;
  try {
    try {
      if (NodeFS.readFileSync(cachePath, "utf8") === cacheJson) return;
    } catch {}
    NodeFS.writeFileSync(tempPath, cacheJson, "utf8");
    NodeFS.renameSync(tempPath, cachePath);
  } catch {
    try {
      NodeFS.rmSync(tempPath, { force: true });
    } catch {}
  }
}

/**
 * Reads active local projects from the tiny JSON boot cache (falling back to read-only SQLite
 * only when the cache is absent or invalid) so cold starts avoid opening a large WAL database.
 */
export async function readBootPrimaryShellSeedJsonAsync(
  stateDir: string,
): Promise<string | undefined> {
  const cachePath = NodePath.join(stateDir, BOOT_PRIMARY_SHELL_CACHE_FILENAME);
  try {
    const raw = await NodeFSP.readFile(cachePath, "utf8");
    const parsed = parseCachedBootPrimaryShellSeed(raw);
    if (parsed.valid) {
      return parsed.seedJson;
    }
  } catch {}
  const snapshot = readBootPrimaryShellSeedFromSqlite(stateDir);
  if (snapshot === undefined) {
    return undefined;
  }
  void writeBootPrimaryShellSeedCacheAsync(stateDir, snapshot.cacheJson);
  return snapshot.seedJson;
}

/** Refreshes `boot-shell-seed.json` off the boot critical path when SQLite is already warm. */
export function refreshBootPrimaryShellSeedCache(stateDir: string): void {
  const snapshot = readBootPrimaryShellSeedFromSqlite(stateDir);
  if (snapshot !== undefined) {
    writeBootPrimaryShellSeedCacheSync(stateDir, snapshot.cacheJson);
  }
}

/** Asynchronously refreshes `boot-shell-seed.json` after boot settles. */
export async function refreshBootPrimaryShellSeedCacheAsync(stateDir: string): Promise<void> {
  const snapshot = readBootPrimaryShellSeedFromSqlite(stateDir);
  if (snapshot !== undefined) {
    await writeBootPrimaryShellSeedCacheAsync(stateDir, snapshot.cacheJson);
  }
}

/** Checks whether persisted remote/saved connection catalog files exist in `stateDir`. */
export async function hasSavedConnectionCatalogFilesAsync(stateDir: string): Promise<boolean> {
  const [hasCatalog, hasLegacy] = await Promise.all([
    NodeFSP.access(NodePath.join(stateDir, "connection-catalog.json")).then(
      () => true,
      () => false,
    ),
    NodeFSP.access(NodePath.join(stateDir, "saved-environments.json")).then(
      () => true,
      () => false,
    ),
  ]);
  return hasCatalog || hasLegacy;
}
