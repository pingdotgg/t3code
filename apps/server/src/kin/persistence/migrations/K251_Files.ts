import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Files: the index of the company's folder tree on disk. New tables and one new message column
// only, so dropping them puts back exactly what was: every doc version stays in
// kin_doc_versions and every file Kin made stays in the attachment store.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per folder or file. The disk decides where it is and its bytes; this row decides
  // what it is (a stable id), who may open it and what points at it. A trashed row keeps its
  // parent, so Restore knows where it came from.
  yield* sql`CREATE TABLE IF NOT EXISTS kin_files (
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    serial INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
    parent_id TEXT,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    disk_name TEXT NOT NULL,
    disk_key TEXT NOT NULL,
    audience TEXT CHECK (audience IN ('team', 'owners')),
    owners_only INTEGER NOT NULL DEFAULT 0 CHECK (owners_only IN (0, 1)),
    role TEXT,
    record_id TEXT,
    source_key TEXT,
    doc_version INTEGER,
    sha256 TEXT,
    bytes INTEGER,
    mime_type TEXT,
    inode TEXT,
    untrusted INTEGER NOT NULL DEFAULT 0 CHECK (untrusted IN (0, 1)),
    created_at INTEGER NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by_kind TEXT NOT NULL CHECK (changed_by_kind IN ('person', 'agent', 'system')),
    changed_by_id TEXT,
    changed_by_key TEXT,
    trashed_at INTEGER,
    trashed_by_kind TEXT CHECK (trashed_by_kind IN ('person', 'agent', 'system')),
    trashed_by_id TEXT,
    trashed_by_key TEXT,
    trashed_reach_json TEXT,
    PRIMARY KEY (org_id, file_id),
    UNIQUE (org_id, serial),
    CHECK ((parent_id IS NULL) = (name = '')),
    CHECK (kind = 'folder' OR audience IS NULL OR audience = 'owners')
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS kin_files_root ON kin_files (org_id)
    WHERE parent_id IS NULL`;
  // Names people see may repeat in a folder, so what one person can't see never changes the
  // name another gets; the name on disk is the one kept unique.
  yield* sql`CREATE INDEX IF NOT EXISTS kin_files_name ON kin_files (org_id, parent_id, name_key)`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS kin_files_disk_name
    ON kin_files (org_id, parent_id, disk_key) WHERE parent_id IS NOT NULL AND trashed_at IS NULL`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS kin_files_role ON kin_files (org_id, role)
    WHERE role IS NOT NULL AND trashed_at IS NULL`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS kin_files_record ON kin_files (org_id, record_id)
    WHERE record_id IS NOT NULL`;
  // What Kin filed it from (`doc:<record>`, `bill:<sha256>`), so a backfill or the Docs mirror
  // never files the same thing twice, and never again once it was deleted for good.
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS kin_files_source ON kin_files (org_id, source_key)
    WHERE source_key IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_files_trashed ON kin_files (org_id, trashed_at)
    WHERE trashed_at IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_files_changed ON kin_files (org_id, changed_at)`;
  // Every change, with who made it, so Activity and Undo are true. A batch is one tap or one
  // tool call; `undone_in` names the batch that undid it. A person's coding-agent key is marked
  // by `coding_agent_key` (and `*_by_key` on the item), never read as the person's own hand.
  yield* sql`CREATE TABLE IF NOT EXISTS kin_file_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    source_key TEXT,
    op TEXT NOT NULL CHECK (op IN
      ('make', 'write', 'move', 'copy', 'rename', 'trash', 'restore', 'label', 'purge')),
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('person', 'agent', 'system')),
    actor_id TEXT,
    for_person_id TEXT,
    wakeup_id TEXT,
    chat_id TEXT,
    coding_agent_key TEXT,
    from_parent TEXT,
    from_name TEXT,
    to_parent TEXT,
    to_name TEXT,
    before_sha TEXT,
    after_sha TEXT,
    before_audience TEXT,
    after_audience TEXT,
    at INTEGER NOT NULL,
    undone_in TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_file_changes_batch
    ON kin_file_changes (org_id, batch_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_file_changes_file
    ON kin_file_changes (org_id, file_id, seq)`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_file_changes_source
    ON kin_file_changes (org_id, source_key) WHERE source_key IS NOT NULL`;
  // The restore copy of each version's bytes, by content, kept in the attachment store under an
  // id only Files hands out, so nothing that clears chat files can remove one.
  yield* sql`CREATE TABLE IF NOT EXISTS kin_file_copies (
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    attachment_id TEXT NOT NULL UNIQUE,
    bytes INTEGER NOT NULL,
    made_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, sha256)
  )`;
  // A widening the host asked about: what was asked, by whom, and a seal over every item it
  // touches and who would gain sight. The tap names only `plan_id`; it runs once, before
  // `expires_at`, and only while the seal still matches.
  yield* sql`CREATE TABLE IF NOT EXISTS kin_file_plans (
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    plan_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    ask TEXT NOT NULL,
    seal TEXT NOT NULL,
    made_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    PRIMARY KEY (org_id, plan_id)
  )`;
  const [column] =
    yield* sql`SELECT 1 FROM pragma_table_info('kin_messages') WHERE name = 'file_refs_json'`;
  if (column === undefined) yield* sql`ALTER TABLE kin_messages ADD COLUMN file_refs_json TEXT`;
});
