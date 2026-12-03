// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure synchronous SQLite store outside Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure synchronous SQLite store outside Effect runtime.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type FleetConfig,
  type FleetConfigPatch,
  type FleetFeedItem,
  type FleetFeedRepo,
  type FleetFeedThread,
  type FleetPeerStatus,
  type FleetRepoEntry,
  type FleetSearchInput,
  type FleetSearchMatch,
  type FleetSearchSource,
  type FleetStatusResult,
  type FleetUpsertRepoInput,
} from "@t3tools/contracts";

export const DEFAULT_MAX_MIRROR_BYTES = 100 * 1024 * 1024; // 100 MiB default cap
export const DEFAULT_SYNC_INTERVAL_SECONDS = 60;
export const DEFAULT_CLONE_ROOT = "~/Documents";

export const DEFAULT_FLEET_CONFIG: FleetConfig = {
  mirrorRole: "mirror",
  maxMirrorBytes: DEFAULT_MAX_MIRROR_BYTES,
  defaultCloneRoot: DEFAULT_CLONE_ROOT,
  syncIntervalSeconds: DEFAULT_SYNC_INTERVAL_SECONDS,
  repoOverrides: [],
};

/** Normalize git remote URLs or `owner/repo` strings to lowercase `owner/repo`. */
export function normalizeRepoIdentifier(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // SSH form: git@github.com:owner/repo.git
  const sshMatch = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch?.[1]) {
    return sshMatch[1].toLowerCase();
  }

  // HTTPS / SSH URL form: https://github.com/owner/repo.git
  try {
    const url = new URL(trimmed);
    const segments = url.pathname
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.git$/i, "")
      .split("/")
      .filter(Boolean);
    if (segments.length >= 2) {
      return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`.toLowerCase();
    }
  } catch {
    // Fall through to plain owner/repo check.
  }

  const plain = trimmed.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(plain)) {
    return plain.toLowerCase();
  }
  return null;
}

export function defaultRemoteUrlForRepo(repository: string): string {
  return `https://github.com/${repository}.git`;
}

export function expandHomeDir(inputPath: string): string {
  if (inputPath === "~") return NodeOS.homedir();
  if (inputPath.startsWith("~/")) {
    return NodePath.join(NodeOS.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/** Escape a user query into a safe FTS5 MATCH expression supporting prefix matching. */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'`*():^~[\]{}]/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"*`).join(" AND ");
}

function makeSnippet(text: string, query: string, maxLen = 220): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const firstTerm = query.trim().toLowerCase().split(/\s+/).find(Boolean);
  if (!firstTerm) return `${clean.slice(0, maxLen - 1)}…`;
  const idx = clean.toLowerCase().indexOf(firstTerm);
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

export class FleetIndexDb {
  readonly dbPath: string;
  readonly #db: NodeSqlite.DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    }
    this.#db = new NodeSqlite.DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#migrate();
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS fleet_config (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_peers (
        environment_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        reachable INTEGER NOT NULL DEFAULT 1,
        is_local INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT,
        last_error TEXT,
        cursor_updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS fleet_threads (
        environment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        project_title TEXT NOT NULL,
        repository TEXT,
        title TEXT NOT NULL,
        branch TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        settled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (environment_id, thread_id)
      );
      CREATE INDEX IF NOT EXISTS fleet_threads_updated_idx
        ON fleet_threads (environment_id, updated_at);

      CREATE TABLE IF NOT EXISTS fleet_items (
        environment_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        source TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (environment_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS fleet_items_thread_idx
        ON fleet_items (environment_id, thread_id);
      CREATE INDEX IF NOT EXISTS fleet_items_updated_idx
        ON fleet_items (environment_id, updated_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS fleet_items_fts USING fts5(
        title,
        text,
        project_title,
        repository,
        machine_label,
        environment_id UNINDEXED,
        thread_id UNINDEXED,
        item_id UNINDEXED,
        source UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS fleet_fts_map (
        environment_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        fts_rowid INTEGER NOT NULL,
        PRIMARY KEY (environment_id, item_id)
      );

      CREATE TABLE IF NOT EXISTS fleet_repos (
        repository TEXT PRIMARY KEY,
        remote_url TEXT,
        title TEXT NOT NULL,
        default_branch TEXT,
        dir TEXT,
        path TEXT,
        skip INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_repo_presence (
        repository TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (repository, environment_id)
      );
    `);
  }

  close(): void {
    this.#db.close();
  }

  getConfig(): FleetConfig {
    const row = this.#db
      .prepare("SELECT value_json FROM fleet_config WHERE key = 'config'")
      .get() as { value_json?: string } | undefined;
    if (!row?.value_json) return { ...DEFAULT_FLEET_CONFIG };
    try {
      const parsed = JSON.parse(row.value_json) as Partial<FleetConfig>;
      return {
        mirrorRole: parsed.mirrorRole === "spoke" ? "spoke" : "mirror",
        maxMirrorBytes:
          typeof parsed.maxMirrorBytes === "number" && parsed.maxMirrorBytes >= 1024 * 1024
            ? parsed.maxMirrorBytes
            : DEFAULT_MAX_MIRROR_BYTES,
        defaultCloneRoot:
          typeof parsed.defaultCloneRoot === "string" && parsed.defaultCloneRoot.trim().length > 0
            ? parsed.defaultCloneRoot.trim()
            : DEFAULT_CLONE_ROOT,
        syncIntervalSeconds:
          typeof parsed.syncIntervalSeconds === "number" && parsed.syncIntervalSeconds >= 10
            ? parsed.syncIntervalSeconds
            : DEFAULT_SYNC_INTERVAL_SECONDS,
        repoOverrides: Array.isArray(parsed.repoOverrides) ? parsed.repoOverrides : [],
      };
    } catch {
      return { ...DEFAULT_FLEET_CONFIG };
    }
  }

  updateConfig(patch: FleetConfigPatch): FleetConfig {
    const current = this.getConfig();
    const next: FleetConfig = {
      mirrorRole: patch.mirrorRole ?? current.mirrorRole,
      maxMirrorBytes: patch.maxMirrorBytes ?? current.maxMirrorBytes,
      defaultCloneRoot: patch.defaultCloneRoot ?? current.defaultCloneRoot,
      syncIntervalSeconds: patch.syncIntervalSeconds ?? current.syncIntervalSeconds,
      repoOverrides: patch.repoOverrides ?? current.repoOverrides,
    };
    this.#db
      .prepare(
        `INSERT INTO fleet_config (key, value_json) VALUES ('config', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(JSON.stringify(next));
    return next;
  }

  getPeerCursor(environmentId: string): string | null {
    const row = this.#db
      .prepare("SELECT cursor_updated_at FROM fleet_peers WHERE environment_id = ?")
      .get(environmentId) as { cursor_updated_at?: string | null } | undefined;
    return row?.cursor_updated_at ?? null;
  }

  upsertPeer(input: {
    readonly environmentId: string;
    readonly label: string;
    readonly reachable: boolean;
    readonly isLocal: boolean;
    readonly lastSyncedAt?: string | null;
    readonly lastError?: string | null;
    readonly cursorUpdatedAt?: string | null;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO fleet_peers (
           environment_id, label, reachable, is_local, last_synced_at, last_error, cursor_updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id) DO UPDATE SET
           label = excluded.label,
           reachable = excluded.reachable,
           is_local = excluded.is_local,
           last_synced_at = COALESCE(excluded.last_synced_at, fleet_peers.last_synced_at),
           last_error = excluded.last_error,
           cursor_updated_at = COALESCE(excluded.cursor_updated_at, fleet_peers.cursor_updated_at)`,
      )
      .run(
        input.environmentId,
        input.label,
        input.reachable ? 1 : 0,
        input.isLocal ? 1 : 0,
        input.lastSyncedAt ?? null,
        input.lastError ?? null,
        input.cursorUpdatedAt ?? null,
      );
  }

  markPeerUnreachable(environmentId: string, label: string, errorMessage: string): void {
    this.#db
      .prepare(
        `INSERT INTO fleet_peers (
           environment_id, label, reachable, is_local, last_synced_at, last_error, cursor_updated_at
         ) VALUES (?, ?, 0, 0, NULL, ?, NULL)
         ON CONFLICT(environment_id) DO UPDATE SET
           label = COALESCE(NULLIF(excluded.label, ''), fleet_peers.label),
           reachable = 0,
           last_error = excluded.last_error`,
      )
      .run(environmentId, label, errorMessage);
  }

  ingestFeed(input: {
    readonly environmentId: string;
    readonly label: string;
    readonly isLocal: boolean;
    readonly syncedAt: string;
    readonly nextCursor: string | null;
    readonly threads: ReadonlyArray<FleetFeedThread>;
    readonly items: ReadonlyArray<FleetFeedItem>;
    readonly repos: ReadonlyArray<FleetFeedRepo>;
  }): { readonly threadsUpserted: number; readonly itemsUpserted: number } {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.upsertPeer({
        environmentId: input.environmentId,
        label: input.label,
        reachable: true,
        isLocal: input.isLocal,
        lastSyncedAt: input.syncedAt,
        lastError: null,
        cursorUpdatedAt: input.nextCursor,
      });

      const upsertThreadStmt = this.#db.prepare(`
        INSERT INTO fleet_threads (
          environment_id, thread_id, project_id, project_title, repository,
          title, branch, archived, settled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(environment_id, thread_id) DO UPDATE SET
          project_id = excluded.project_id,
          project_title = excluded.project_title,
          repository = excluded.repository,
          title = excluded.title,
          branch = excluded.branch,
          archived = excluded.archived,
          settled = excluded.settled,
          updated_at = excluded.updated_at
      `);

      const lookupFtsRowIdStmt = this.#db.prepare(
        "SELECT fts_rowid FROM fleet_fts_map WHERE environment_id = ? AND item_id = ?",
      );
      const deleteFtsByRowIdStmt = this.#db.prepare(
        "DELETE FROM fleet_items_fts WHERE rowid = ?",
      );
      const insertFtsItemStmt = this.#db.prepare(`
        INSERT INTO fleet_items_fts (
          title, text, project_title, repository, machine_label,
          environment_id, thread_id, item_id, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const upsertFtsMapStmt = this.#db.prepare(`
        INSERT INTO fleet_fts_map (environment_id, item_id, fts_rowid)
        VALUES (?, ?, ?)
        ON CONFLICT(environment_id, item_id) DO UPDATE SET fts_rowid = excluded.fts_rowid
      `);

      const replaceFtsRow = (
        title: string,
        text: string,
        projectTitle: string,
        repository: string,
        machineLabel: string,
        environmentId: string,
        threadId: string,
        itemId: string,
        source: string,
      ) => {
        const prev = lookupFtsRowIdStmt.get(environmentId, itemId) as
          | { fts_rowid?: number }
          | undefined;
        if (prev?.fts_rowid !== undefined) {
          deleteFtsByRowIdStmt.run(prev.fts_rowid);
        }
        const inserted = insertFtsItemStmt.run(
          title,
          text,
          projectTitle,
          repository,
          machineLabel,
          environmentId,
          threadId,
          itemId,
          source,
        );
        upsertFtsMapStmt.run(environmentId, itemId, Number(inserted.lastInsertRowid));
      };

      const threadMeta = new Map<
        string,
        { title: string; projectTitle: string; repository: string }
      >();

      for (const t of input.threads) {
        upsertThreadStmt.run(
          input.environmentId,
          t.threadId,
          t.projectId,
          t.projectTitle,
          t.repository,
          t.title,
          t.branch,
          t.archived ? 1 : 0,
          t.settled ? 1 : 0,
          t.createdAt,
          t.updatedAt,
        );
        threadMeta.set(t.threadId, {
          title: t.title,
          projectTitle: t.projectTitle,
          repository: t.repository ?? "",
        });
        // Maintain a dedicated title FTS row per thread so title-only matches always hit.
        const titleItemId = `title:${t.threadId}`;
        replaceFtsRow(
          t.title,
          `${t.title} ${t.branch ?? ""}`.trim(),
          t.projectTitle,
          t.repository ?? "",
          input.label,
          input.environmentId,
          t.threadId,
          titleItemId,
          "title",
        );
      }

      const upsertItemStmt = this.#db.prepare(`
        INSERT INTO fleet_items (
          environment_id, item_id, thread_id, source, text, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(environment_id, item_id) DO UPDATE SET
          source = excluded.source,
          text = excluded.text,
          updated_at = excluded.updated_at
      `);

      const lookupThreadStmt = this.#db.prepare(
        "SELECT title, project_title, repository FROM fleet_threads WHERE environment_id = ? AND thread_id = ?",
      );

      for (const item of input.items) {
        upsertItemStmt.run(
          input.environmentId,
          item.itemId,
          item.threadId,
          item.source,
          item.text,
          item.createdAt,
          item.updatedAt,
        );
        let meta = threadMeta.get(item.threadId);
        if (!meta) {
          const row = lookupThreadStmt.get(input.environmentId, item.threadId) as
            | { title?: string; project_title?: string; repository?: string | null }
            | undefined;
          meta = {
            title: row?.title ?? "",
            projectTitle: row?.project_title ?? "",
            repository: row?.repository ?? "",
          };
          threadMeta.set(item.threadId, meta);
        }
        replaceFtsRow(
          meta.title,
          item.text,
          meta.projectTitle,
          meta.repository,
          input.label,
          input.environmentId,
          item.threadId,
          item.itemId,
          item.source,
        );
      }

      const upsertRepoStmt = this.#db.prepare(`
        INSERT INTO fleet_repos (
          repository, remote_url, title, default_branch, dir, path, skip, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository) DO UPDATE SET
          remote_url = COALESCE(excluded.remote_url, fleet_repos.remote_url),
          title = COALESCE(NULLIF(excluded.title, ''), fleet_repos.title),
          default_branch = COALESCE(excluded.default_branch, fleet_repos.default_branch),
          dir = COALESCE(excluded.dir, fleet_repos.dir),
          path = COALESCE(excluded.path, fleet_repos.path),
          skip = CASE WHEN excluded.skip = 1 THEN 1 ELSE fleet_repos.skip END,
          updated_at = excluded.updated_at
      `);

      const upsertPresenceStmt = this.#db.prepare(`
        INSERT INTO fleet_repo_presence (
          repository, environment_id, project_id, workspace_root, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(repository, environment_id) DO UPDATE SET
          project_id = excluded.project_id,
          workspace_root = excluded.workspace_root,
          updated_at = excluded.updated_at
      `);

      for (const r of input.repos) {
        const normalized = normalizeRepoIdentifier(r.repository);
        if (!normalized) continue;
        upsertRepoStmt.run(
          normalized,
          r.remoteUrl ?? defaultRemoteUrlForRepo(normalized),
          r.title || normalized.split("/")[1] || normalized,
          r.defaultBranch,
          r.dir,
          r.path,
          r.skip ? 1 : 0,
          input.syncedAt,
        );
        if (r.projectId && r.workspaceRoot) {
          upsertPresenceStmt.run(
            normalized,
            input.environmentId,
            r.projectId,
            r.workspaceRoot,
            input.syncedAt,
          );
        }
      }

      this.#db.exec("COMMIT");
      return {
        threadsUpserted: input.threads.length,
        itemsUpserted: input.items.length,
      };
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  upsertCatalogRepo(input: FleetUpsertRepoInput, nowIso: string): void {
    const normalized = normalizeRepoIdentifier(input.repository);
    if (!normalized) {
      throw new Error(`Invalid repository identifier: "${input.repository}"`);
    }
    const repoName = normalized.split("/")[1] ?? normalized;
    this.#db
      .prepare(
        `INSERT INTO fleet_repos (
           repository, remote_url, title, default_branch, dir, path, skip, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repository) DO UPDATE SET
           remote_url = COALESCE(excluded.remote_url, fleet_repos.remote_url),
           title = COALESCE(NULLIF(excluded.title, ''), fleet_repos.title),
           default_branch = COALESCE(excluded.default_branch, fleet_repos.default_branch),
           dir = COALESCE(excluded.dir, fleet_repos.dir),
           path = COALESCE(excluded.path, fleet_repos.path),
           skip = excluded.skip,
           updated_at = excluded.updated_at`,
      )
      .run(
        normalized,
        input.remoteUrl !== undefined ? input.remoteUrl : defaultRemoteUrlForRepo(normalized),
        input.title ?? repoName,
        input.defaultBranch ?? null,
        input.dir ?? null,
        input.path ?? null,
        input.skip ? 1 : 0,
        nowIso,
      );
  }

  recordRepoPresence(input: {
    readonly repository: string;
    readonly environmentId: string;
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly title: string;
    readonly remoteUrl?: string | null;
    readonly nowIso: string;
  }): void {
    const normalized = normalizeRepoIdentifier(input.repository);
    if (!normalized) return;
    this.upsertCatalogRepo(
      {
        repository: normalized,
        remoteUrl: input.remoteUrl ?? defaultRemoteUrlForRepo(normalized),
        title: input.title,
      },
      input.nowIso,
    );
    this.#db
      .prepare(
        `INSERT INTO fleet_repo_presence (
           repository, environment_id, project_id, workspace_root, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repository, environment_id) DO UPDATE SET
           project_id = excluded.project_id,
           workspace_root = excluded.workspace_root,
           updated_at = excluded.updated_at`,
      )
      .run(normalized, input.environmentId, input.projectId, input.workspaceRoot, input.nowIso);
  }

  listRepos(): ReadonlyArray<FleetRepoEntry> {
    const repoRows = this.#db
      .prepare(
        `SELECT repository, remote_url, title, default_branch, dir, path, skip
         FROM fleet_repos
         ORDER BY repository ASC`,
      )
      .all() as Array<{
      repository: string;
      remote_url: string | null;
      title: string;
      default_branch: string | null;
      dir: string | null;
      path: string | null;
      skip: number;
    }>;

    const presenceRows = this.#db
      .prepare(
        `SELECT rp.repository, rp.environment_id, rp.project_id, rp.workspace_root,
                COALESCE(p.label, rp.environment_id) AS machine_label,
                COALESCE(p.reachable, 0) AS reachable
         FROM fleet_repo_presence rp
         LEFT JOIN fleet_peers p ON p.environment_id = rp.environment_id`,
      )
      .all() as Array<{
      repository: string;
      environment_id: string;
      project_id: string;
      workspace_root: string;
      machine_label: string;
      reachable: number;
    }>;

    const byRepo = new Map<string, FleetRepoEntry["presentOn"][number][]>();
    for (const row of presenceRows) {
      const list = byRepo.get(row.repository) ?? [];
      list.push({
        environmentId: EnvironmentId.make(row.environment_id),
        machineLabel: row.machine_label,
        projectId: ProjectId.make(row.project_id),
        workspaceRoot: row.workspace_root,
        reachable: row.reachable === 1,
      });
      byRepo.set(row.repository, list);
    }

    return repoRows.map((row) => ({
      repository: row.repository,
      remoteUrl: row.remote_url,
      title: row.title,
      defaultBranch: row.default_branch,
      dir: row.dir,
      path: row.path,
      skip: row.skip === 1,
      presentOn: byRepo.get(row.repository) ?? [],
    }));
  }

  exportLocalFeed(input: {
    readonly localEnvironmentId: string;
    readonly localLabel: string;
    readonly since: string | null;
    readonly limit: number;
    readonly generatedAt: string;
  }): {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly generatedAt: string;
    readonly nextCursor: string | null;
    readonly threads: ReadonlyArray<FleetFeedThread>;
    readonly items: ReadonlyArray<FleetFeedItem>;
    readonly repos: ReadonlyArray<FleetFeedRepo>;
  } {
    const clampedLimit = Math.max(1, Math.min(input.limit, 2000));
    const sinceParam = input.since ?? "";

    const threadRows = this.#db
      .prepare(
        `SELECT thread_id, project_id, project_title, repository, title, branch,
                archived, settled, created_at, updated_at
         FROM fleet_threads
         WHERE environment_id = ? AND updated_at > ?
         ORDER BY updated_at ASC
         LIMIT ?`,
      )
      .all(input.localEnvironmentId, sinceParam, clampedLimit) as Array<{
      thread_id: string;
      project_id: string;
      project_title: string;
      repository: string | null;
      title: string;
      branch: string | null;
      archived: number;
      settled: number;
      created_at: string;
      updated_at: string;
    }>;

    const itemRows = this.#db
      .prepare(
        `SELECT item_id, thread_id, source, text, created_at, updated_at
         FROM fleet_items
         WHERE environment_id = ? AND updated_at > ?
         ORDER BY updated_at ASC
         LIMIT ?`,
      )
      .all(input.localEnvironmentId, sinceParam, clampedLimit * 4) as Array<{
      item_id: string;
      thread_id: string;
      source: FleetSearchSource;
      text: string;
      created_at: string;
      updated_at: string;
    }>;

    const repoRows = this.#db
      .prepare(
        `SELECT r.repository, r.remote_url, r.title, r.default_branch, r.dir, r.path, r.skip,
                rp.project_id, rp.workspace_root
         FROM fleet_repos r
         LEFT JOIN fleet_repo_presence rp
           ON rp.repository = r.repository AND rp.environment_id = ?
         ORDER BY r.repository ASC`,
      )
      .all(input.localEnvironmentId) as Array<{
      repository: string;
      remote_url: string | null;
      title: string;
      default_branch: string | null;
      dir: string | null;
      path: string | null;
      skip: number;
      project_id: string | null;
      workspace_root: string | null;
    }>;

    let maxUpdatedAt: string | null = input.since;
    for (const t of threadRows) {
      if (!maxUpdatedAt || t.updated_at > maxUpdatedAt) maxUpdatedAt = t.updated_at;
    }
    for (const i of itemRows) {
      if (!maxUpdatedAt || i.updated_at > maxUpdatedAt) maxUpdatedAt = i.updated_at;
    }

    return {
      environmentId: EnvironmentId.make(input.localEnvironmentId),
      label: input.localLabel,
      generatedAt: input.generatedAt,
      nextCursor: maxUpdatedAt,
      threads: threadRows.map((t) => ({
        threadId: ThreadId.make(t.thread_id),
        projectId: ProjectId.make(t.project_id),
        projectTitle: t.project_title,
        repository: t.repository,
        title: t.title,
        branch: t.branch,
        archived: t.archived === 1,
        settled: t.settled === 1,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
      })),
      items: itemRows.map((i) => ({
        itemId: i.item_id,
        threadId: ThreadId.make(i.thread_id),
        source: i.source,
        text: i.text,
        createdAt: i.created_at,
        updatedAt: i.updated_at,
      })),
      repos: repoRows.map((r) => ({
        repository: r.repository,
        remoteUrl: r.remote_url,
        title: r.title,
        defaultBranch: r.default_branch,
        dir: r.dir,
        path: r.path,
        skip: r.skip === 1,
        projectId: r.project_id ? ProjectId.make(r.project_id) : null,
        workspaceRoot: r.workspace_root,
      })),
    };
  }

  search(input: FleetSearchInput, localEnvironmentId: string): ReadonlyArray<FleetSearchMatch> {
    const ftsQuery = buildSafeFtsQuery(input.query);
    if (!ftsQuery) return [];
    const limit = Math.max(1, Math.min(input.limit ?? 30, 100));
    const includeArchived = input.includeArchived ?? true;
    const includeLocal = input.includeLocal ?? true;

    const rawLimit = limit * 6;
    const rows = this.#db
      .prepare(
        `SELECT
           fts.environment_id,
           fts.thread_id,
           fts.item_id,
           fts.source,
           fts.text AS matched_text,
           bm25(fleet_items_fts, 4.0, 1.0, 2.0, 2.0, 1.5) AS rank_score,
           t.project_id,
           t.project_title,
           t.repository,
           t.title,
           t.branch,
           t.archived,
           t.settled,
           t.updated_at,
           i.created_at AS message_created_at,
           COALESCE(p.label, fts.machine_label) AS machine_label,
           COALESCE(p.reachable, 0) AS reachable,
           p.last_synced_at
         FROM fleet_items_fts AS fts
         JOIN fleet_threads AS t
           ON t.environment_id = fts.environment_id AND t.thread_id = fts.thread_id
         LEFT JOIN fleet_items AS i
           ON i.environment_id = fts.environment_id AND i.item_id = fts.item_id
         LEFT JOIN fleet_peers AS p
           ON p.environment_id = fts.environment_id
         WHERE fleet_items_fts MATCH ?
           AND (? IS NULL OR fts.environment_id = ?)
           AND (? = 1 OR t.archived = 0)
           AND (? = 1 OR fts.environment_id != ?)
         ORDER BY rank_score ASC, t.updated_at DESC
         LIMIT ?`,
      )
      .all(
        ftsQuery,
        input.environmentId ?? null,
        input.environmentId ?? null,
        includeArchived ? 1 : 0,
        includeLocal ? 1 : 0,
        localEnvironmentId,
        rawLimit,
      ) as Array<{
      environment_id: string;
      thread_id: string;
      item_id: string;
      source: FleetSearchSource;
      matched_text: string;
      project_id: string;
      project_title: string;
      repository: string | null;
      title: string;
      branch: string | null;
      archived: number;
      settled: number;
      updated_at: string;
      message_created_at: string | null;
      machine_label: string;
      reachable: number;
      last_synced_at: string | null;
    }>;

    // Deduplicate to best hit per (environment_id, thread_id).
    const seen = new Set<string>();
    const matches: FleetSearchMatch[] = [];
    for (const row of rows) {
      const key = `${row.environment_id}:${row.thread_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        environmentId: EnvironmentId.make(row.environment_id),
        machineLabel: row.machine_label,
        threadId: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        projectTitle: row.project_title,
        repository: row.repository,
        title: row.title,
        branch: row.branch,
        source: row.source,
        snippet: makeSnippet(row.matched_text || row.title, input.query),
        archived: row.archived === 1,
        settled: row.settled === 1,
        reachable: row.reachable === 1,
        lastSyncedAt: row.last_synced_at,
        updatedAt: row.updated_at,
        messageCreatedAt: row.message_created_at,
      });
      if (matches.length >= limit) break;
    }

    return matches;
  }

  /** Prunes oldest mirrored non-local items if the SQLite file exceeds `maxMirrorBytes`. */
  enforceDiskBudget(maxMirrorBytes: number): number {
    if (this.dbPath === ":memory:") return 0;
    const currentSize = this.getDbBytes();
    if (currentSize <= maxMirrorBytes) return 0;

    const toDelete = this.#db
      .prepare(
        `SELECT i.environment_id, i.item_id
         FROM fleet_items i
         JOIN fleet_peers p ON p.environment_id = i.environment_id
         WHERE p.is_local = 0
         ORDER BY i.updated_at ASC
         LIMIT 500`,
      )
      .all() as Array<{ environment_id: string; item_id: string }>;

    if (toDelete.length === 0) return 0;

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const delItem = this.#db.prepare(
        "DELETE FROM fleet_items WHERE environment_id = ? AND item_id = ?",
      );
      const lookupFts = this.#db.prepare(
        "SELECT fts_rowid FROM fleet_fts_map WHERE environment_id = ? AND item_id = ?",
      );
      const delFts = this.#db.prepare("DELETE FROM fleet_items_fts WHERE rowid = ?");
      const delMap = this.#db.prepare(
        "DELETE FROM fleet_fts_map WHERE environment_id = ? AND item_id = ?",
      );
      for (const row of toDelete) {
        delItem.run(row.environment_id, row.item_id);
        const mapped = lookupFts.get(row.environment_id, row.item_id) as
          | { fts_rowid?: number }
          | undefined;
        if (mapped?.fts_rowid !== undefined) {
          delFts.run(mapped.fts_rowid);
          delMap.run(row.environment_id, row.item_id);
        }
      }
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
    return toDelete.length;
  }

  getDbBytes(): number {
    if (this.dbPath === ":memory:") return 0;
    try {
      let total = NodeFS.statSync(this.dbPath).size;
      for (const suffix of ["-wal", "-shm"]) {
        try {
          total += NodeFS.statSync(`${this.dbPath}${suffix}`).size;
        } catch {
          // ignore absent sidecar
        }
      }
      return total;
    } catch {
      return 0;
    }
  }

  getStatus(localEnvironmentId: EnvironmentId, localLabel: string): FleetStatusResult {
    const peerRows = this.#db
      .prepare(
        `SELECT p.environment_id, p.label, p.reachable, p.is_local, p.last_synced_at, p.last_error,
                (SELECT COUNT(*) FROM fleet_threads t WHERE t.environment_id = p.environment_id) AS thread_count,
                (SELECT COUNT(*) FROM fleet_items i WHERE i.environment_id = p.environment_id) AS item_count
         FROM fleet_peers p
         ORDER BY p.is_local DESC, p.label ASC`,
      )
      .all() as Array<{
      environment_id: string;
      label: string;
      reachable: number;
      is_local: number;
      last_synced_at: string | null;
      last_error: string | null;
      thread_count: number;
      item_count: number;
    }>;

    const repoCountRow = this.#db.prepare("SELECT COUNT(*) AS cnt FROM fleet_repos").get() as {
      cnt: number;
    };

    const peers: FleetPeerStatus[] = peerRows.map((p) => ({
      environmentId: EnvironmentId.make(p.environment_id),
      label: p.label,
      reachable: p.reachable === 1,
      isLocal: p.is_local === 1,
      lastSyncedAt: p.last_synced_at,
      lastError: p.last_error,
      threadCount: p.thread_count,
      itemCount: p.item_count,
    }));

    return {
      localEnvironmentId,
      localLabel,
      config: this.getConfig(),
      dbBytes: this.getDbBytes(),
      totalThreads: peers.reduce((sum, p) => sum + p.threadCount, 0),
      totalItems: peers.reduce((sum, p) => sum + p.itemCount, 0),
      totalRepos: repoCountRow?.cnt ?? 0,
      peers,
    };
  }
}
