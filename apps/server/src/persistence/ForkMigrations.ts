import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import trogonTaskAttempts from "./ForkMigrations/010_TrogonTaskAttempts.ts";
import trogonTaskSchedules from "./ForkMigrations/009_TrogonTaskSchedules.ts";
import projectCoordinatorWorkers from "./ForkMigrations/003_ProjectCoordinatorWorkers.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  runMigrations,
  type RunMigrationsOptions,
} from "./Migrations.ts";

// Fork-only schema lives in its own ledger so fork and upstream migration ids never collide.
const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

const forkMigrationEntries = [
  [
    1,
    "ManagedWorkspaceSlots",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE managed_workspace_slots (
          reservation_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL UNIQUE,
          preparation_id TEXT NOT NULL,
          project_root TEXT NOT NULL,
          binary TEXT NOT NULL,
          pool_config TEXT NOT NULL,
          pool_root TEXT NOT NULL,
          slot_count INTEGER NOT NULL,
          repository TEXT NOT NULL,
          commit_sha TEXT NOT NULL,
          branch TEXT NOT NULL,
          path TEXT,
          released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1))
        ) STRICT
      `;
      yield* sql`
        CREATE INDEX managed_workspace_slots_path
        ON managed_workspace_slots (path, thread_id)
      `;
    }),
  ],
  [
    2,
    "ManagedWorkspaceGuestLeases",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE managed_workspace_slots ADD COLUMN guest_config TEXT`;
      yield* sql`
        ALTER TABLE managed_workspace_slots ADD COLUMN guest_state TEXT
        CHECK (guest_state IN ('planned', 'creating', 'ready', 'stopping', 'stopped'))
      `;
      yield* sql`ALTER TABLE managed_workspace_slots ADD COLUMN guest_lease_id TEXT`;
      yield* sql`ALTER TABLE managed_workspace_slots ADD COLUMN guest_cwd TEXT`;
      yield* sql`ALTER TABLE managed_workspace_slots ADD COLUMN guest_deadline_ms INTEGER`;
      yield* sql`
        CREATE UNIQUE INDEX managed_workspace_guest_lease_id
        ON managed_workspace_slots (guest_lease_id) WHERE guest_lease_id IS NOT NULL
      `;
      yield* sql`
        CREATE UNIQUE INDEX managed_workspace_active_path
        ON managed_workspace_slots (path) WHERE released = 0 AND path IS NOT NULL
      `;
    }),
  ],
  [3, "ProjectCoordinatorWorkers", projectCoordinatorWorkers],
  [
    4,
    "BrokerSandboxes",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE broker_sandboxes (
          id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          broker_name TEXT NOT NULL UNIQUE,
          configuration TEXT NOT NULL,
          timeout_ms INTEGER NOT NULL,
          lease_id TEXT,
          state TEXT NOT NULL,
          deadline_ms INTEGER,
          created_at_ms INTEGER NOT NULL,
          observed_at_ms INTEGER
        ) STRICT
      `;
    }),
  ],
  [
    5,
    "BrokerSandboxConversations",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE broker_sandbox_conversations (
      thread_id TEXT PRIMARY KEY,
      resource_id TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      control_root TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    ) STRICT`;
    }),
  ],
  [
    6,
    "SharedBrokerSandboxConversations",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE broker_sandbox_conversations_shared (
      thread_id TEXT PRIMARY KEY,resource_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,provider_instance_id TEXT NOT NULL,control_root TEXT NOT NULL,created_at_ms INTEGER NOT NULL
    ) STRICT`;
      yield* sql`INSERT INTO broker_sandbox_conversations_shared (thread_id,resource_id,request_id,project_id,provider_instance_id,control_root,created_at_ms)
      SELECT thread_id,resource_id,request_id,project_id,provider_instance_id,control_root,created_at_ms FROM broker_sandbox_conversations`;
      yield* sql`DROP TABLE broker_sandbox_conversations`;
      yield* sql`ALTER TABLE broker_sandbox_conversations_shared RENAME TO broker_sandbox_conversations`;
      yield* sql`CREATE INDEX broker_sandbox_conversations_resource_page ON broker_sandbox_conversations (resource_id,created_at_ms,thread_id)`;
    }),
  ],
  [
    7,
    "GitHubInbox",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE github_inbox_pages (
        account_id TEXT NOT NULL, credential_scope TEXT NOT NULL, filters INTEGER NOT NULL, page INTEGER NOT NULL,
        synced_at INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (account_id, filters, page)
      ) STRICT`;
      yield* sql`CREATE TABLE github_inbox_outbox (
        account_id TEXT NOT NULL, thread_id TEXT NOT NULL, updated_at TEXT NOT NULL,
        repository TEXT, number INTEGER, created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, reason TEXT,
        PRIMARY KEY (account_id, thread_id)
      ) STRICT`;
      yield* sql`CREATE INDEX github_inbox_outbox_due ON github_inbox_outbox(retry_at) WHERE retry_at IS NOT NULL`;
      yield* sql`CREATE TABLE github_inbox_done (
        account_id TEXT NOT NULL, thread_id TEXT NOT NULL, repository TEXT NOT NULL,
        number INTEGER NOT NULL, updated_at TEXT NOT NULL, completed_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, thread_id)
      ) STRICT`;
    }),
  ],
  [
    8,
    "GitHubInboxIndexes",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE INDEX github_inbox_pages_scope ON github_inbox_pages (credential_scope, synced_at DESC)`;
      yield* sql`CREATE INDEX github_inbox_done_item ON github_inbox_done (account_id, repository, number)`;
    }),
  ],
  [9, "TrogonTaskSchedules", trogonTaskSchedules],
  [10, "TrogonTaskAttempts", trogonTaskAttempts],
] as const;

interface ForkLedgerRow {
  readonly id: number;
  readonly name: string;
}

const legacySandboxNames = [
  "ManagedWorkspaceSlots",
  "ManagedWorkspaceGuestLeases",
  "BrokerSandboxes",
  "BrokerSandboxConversations",
  "SharedBrokerSandboxConversations",
] as const;

const forkLedgerKind = (rows: readonly ForkLedgerRow[]) => {
  if (
    rows.length <= forkMigrationEntries.length &&
    rows.every(
      (row, index) =>
        row.id === forkMigrationEntries[index]?.[0] &&
        row.name === forkMigrationEntries[index]?.[1],
    )
  )
    return "canonical";
  if (
    rows.length >= 3 &&
    rows.length <= legacySandboxNames.length &&
    rows.every((row, index) => row.id === index + 1 && row.name === legacySandboxNames[index])
  )
    return "legacy-sandbox";
  return "invalid";
};

// Older source builds used upstream ids for fork-only migrations.
const staleForkRows = [
  { upstreamId: 127, name: "ManagedWorkspaceSlots", forkId: 1 },
  { upstreamId: 128, name: "ManagedWorkspaceGuestLeases", forkId: 2 },
  { upstreamId: 129, name: "ProjectCoordinatorWorkers", forkId: 3 },
] as const;

const tableExists = Effect.fn("tableExists")(function* (name: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`;
  return rows.length > 0;
});

const findStaleRows = Effect.fn("findStaleForkRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists("effect_sql_migrations"))) return [];
  const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id IN (127, 128, 129)
  `;
  return staleForkRows.filter((stale) =>
    recorded.some((row) => row.migration_id === stale.upstreamId && row.name === stale.name),
  );
});

const readForkLedger = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists(FORK_MIGRATIONS_TABLE))) return [];
  return yield* sql<ForkLedgerRow>`SELECT migration_id AS id,name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id`;
});

const repairSandboxForkLedger = Effect.fn("repairSandboxForkLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const kind = forkLedgerKind(yield* readForkLedger());
  if (kind === "invalid")
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: "The fork migration ledger contains an unrecognized or conflicting migration.",
    });
  if (kind === "canonical") return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* readForkLedger();
      const current = forkLedgerKind(rows);
      if (current === "canonical") return;
      if (
        current !== "legacy-sandbox" ||
        !(yield* tableExists("broker_sandboxes")) ||
        (rows.length >= 4 && !(yield* tableExists("broker_sandbox_conversations")))
      ) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "The legacy sandbox migration ledger does not match its recorded schema.",
        });
      }
      for (const row of rows.slice(2).reverse()) {
        yield* sql`UPDATE ${sql(FORK_MIGRATIONS_TABLE)} SET migration_id = ${row.id + 1} WHERE migration_id = ${row.id} AND name = ${row.name}`;
      }
      yield* projectCoordinatorWorkers;
      yield* sql`INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id,name) VALUES (3,'ProjectCoordinatorWorkers')`;
    }),
  );
});

/**
 * Moves the stale rows to the fork ledger. Their DDL already ran, so it is recorded, not re-run.
 * Published upstream migrations then run normally.
 */
export const repairStaleForkMigrations = Effect.fn("repairStaleForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* repairSandboxForkLedger();
  // Taking the write lock only when needed keeps CLI no-op startups from contending with the server.
  if ((yield* findStaleRows()).length === 0) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const stale = yield* findStaleRows();
      if (stale.length === 0) return;
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(FORK_MIGRATIONS_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      const recorded = yield* readForkLedger();
      for (const { name, forkId } of stale) {
        const destination = recorded.find((row) => row.id === forkId);
        if (destination !== undefined && destination.name !== name)
          return yield* new Migrator.MigrationError({
            kind: "BadState",
            message: "A stale upstream migration conflicts with the fork ledger.",
          });
      }
      for (const { upstreamId, name, forkId } of stale) {
        if (!recorded.some((row) => row.id === forkId))
          yield* sql`INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name) VALUES (${forkId}, ${name})`;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${upstreamId} AND name = ${name}`;
      }
    }),
  );
});

const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  if ((yield* findStaleRows()).length > 0) return true;
  const rows = yield* readForkLedger();
  return forkLedgerKind(rows) !== "canonical" || rows.length < forkMigrationEntries.length;
});

const runForkLedger = Migrator.make({});

/** Upstream migrations first, so fork migrations only ever see the schema they were written on. */
export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  yield* repairSandboxForkLedger();
  return yield* runForkLedger({
    table: FORK_MIGRATIONS_TABLE,
    loader: Migrator.fromRecord(
      Object.fromEntries(
        forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
  });
});

/**
 * Upstream's history check rejects legacy fork ids sitting in its ledger, so every check made
 * before `repairStaleForkMigrations` goes through here. Stale rows report "nothing recorded",
 * which makes callers migrate, and the repair runs first in `runAllMigrations`.
 */
export const checkForkAwareMigrations = Effect.fn("checkForkAwareMigrations")(function* (
  throughId?: number,
) {
  if ((yield* findStaleRows()).length > 0) return { latest: 0, preview: false };
  return yield* checkMigrations(throughId);
});

export const checkForkAwareDatabaseFile = Effect.fn("checkForkAwareDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkForkAwareMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

export const hasPendingAnyMigrations = Effect.fn("hasPendingAnyMigrations")(function* () {
  return (
    (yield* checkForkAwareMigrations()).latest < BUILD_MIGRATION_HEAD ||
    (yield* hasPendingForkMigrations())
  );
});

/** Every startup path calls this instead of upstream's `runMigrations`. */
export const runAllMigrations = Effect.fn("runAllMigrations")(function* (
  options: RunMigrationsOptions = {},
) {
  yield* repairStaleForkMigrations();
  const executed = yield* runMigrations(options);
  if (options.toMigrationInclusive === undefined) yield* runForkMigrations();
  return executed;
});
