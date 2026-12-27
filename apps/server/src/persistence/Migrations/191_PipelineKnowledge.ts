import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pipeline_crystal_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config_json TEXT NOT NULL CHECK (json_valid(config_json))
    )
  `;
  yield* sql`
    CREATE TABLE pipeline_crystal_terms (
      term TEXT PRIMARY KEY NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('latent', 'contour', 'nucleus')),
      occurrences TEXT NOT NULL CHECK (json_valid(occurrences)),
      crystal_id TEXT REFERENCES pipeline_crystals(id) ON DELETE CASCADE,
      CHECK ((status = 'nucleus') = (crystal_id IS NOT NULL))
    )
  `;
  yield* sql`CREATE INDEX pipeline_crystal_terms_status ON pipeline_crystal_terms(status)`;
  yield* sql`
    CREATE TABLE pipeline_crystals (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('seed', 'nucleus')),
      stage TEXT NOT NULL DEFAULT 'candidate' CHECK (stage IN ('candidate', 'formal')),
      type TEXT CHECK (type IN ('entity', 'concept', 'claim', 'process', 'rule', 'project')),
      dormant INTEGER NOT NULL DEFAULT 0 CHECK (dormant IN (0, 1)),
      slot INTEGER UNIQUE CHECK (slot BETWEEN 1 AND 3),
      notified INTEGER NOT NULL DEFAULT 0 CHECK (notified IN (0, 1)),
      checklist TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(checklist)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      formal_at TEXT,
      CHECK (slot IS NULL OR (origin = 'seed' AND stage = 'candidate' AND dormant = 0)),
      CHECK ((stage = 'formal') = (formal_at IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE INDEX pipeline_crystals_dormancy ON pipeline_crystals(updated_at)
    WHERE origin = 'nucleus' AND stage = 'candidate' AND dormant = 0
  `;
  yield* sql`
    CREATE TABLE pipeline_crystal_materials (
      id INTEGER PRIMARY KEY,
      crystal_id TEXT NOT NULL REFERENCES pipeline_crystals(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('turn', 'bundle', 'note')),
      ref TEXT NOT NULL CHECK (json_valid(ref)),
      source TEXT NOT NULL CHECK (source IN ('auto', 'auto-semantic', 'user')),
      created_at TEXT NOT NULL,
      UNIQUE (crystal_id, kind, ref)
    )
  `;
  yield* sql`CREATE INDEX pipeline_material_overlap ON pipeline_crystal_materials(kind, ref, crystal_id)`;
  yield* sql`
    CREATE TABLE pipeline_crystal_bundles (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      name TEXT,
      anchor_ids TEXT NOT NULL CHECK (json_valid(anchor_ids)),
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX pipeline_bundles_thread ON pipeline_crystal_bundles(thread_id, created_at)`;
  yield* sql`
    CREATE TABLE pipeline_crystal_processed_anchors (
      anchor_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX pipeline_anchors_thread ON pipeline_crystal_processed_anchors(thread_id)`;
  yield* sql`
    CREATE TABLE pipeline_reference_links (
      from_uri TEXT NOT NULL,
      to_uri TEXT NOT NULL,
      to_kind TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('message', 'body', 'manual')),
      thread_id TEXT,
      message_id TEXT,
      role TEXT CHECK (role IN ('user', 'assistant')),
      label TEXT,
      created_at TEXT NOT NULL,
      to_thread_id TEXT,
      to_message_id TEXT,
      PRIMARY KEY (from_uri, to_uri, source),
      CHECK (from_uri <> to_uri)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX pipeline_links_backlinks ON pipeline_reference_links(to_uri, created_at DESC)`;
  yield* sql`CREATE INDEX pipeline_links_thread ON pipeline_reference_links(thread_id) WHERE thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX pipeline_links_message ON pipeline_reference_links(message_id) WHERE message_id IS NOT NULL`;
  yield* sql`CREATE INDEX pipeline_links_target_thread ON pipeline_reference_links(to_thread_id) WHERE to_thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX pipeline_links_target_message ON pipeline_reference_links(to_message_id) WHERE to_message_id IS NOT NULL`;
  yield* sql`
    CREATE TABLE pipeline_snippets (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      message_id TEXT,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX pipeline_snippets_thread ON pipeline_snippets(thread_id, updated_at DESC)`;
  yield* sql`
    CREATE TABLE pipeline_scratch_refs (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT,
      label TEXT NOT NULL,
      content TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('text', 'reference')),
      source_uri TEXT,
      promoted_uri TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX pipeline_scratch_expiry ON pipeline_scratch_refs(expires_at)`;
  yield* sql`CREATE INDEX pipeline_scratch_thread ON pipeline_scratch_refs(thread_id, expires_at)`;

  // The projector can commit a message just before shutdown. The reactor consumes this durable
  // queue and re-reads the current body, so streaming, edits and a restart can't leave stale edges.
  yield* sql`
    CREATE TABLE pipeline_reference_index_queue (
      message_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX pipeline_reference_queue_thread ON pipeline_reference_index_queue(thread_id)`;
  yield* sql`
    INSERT INTO pipeline_reference_index_queue
    SELECT m.message_id, m.thread_id FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t USING (thread_id)
    WHERE t.deleted_at IS NULL AND m.streaming = 0 AND m.role IN ('user', 'assistant')
      AND (instr(lower(m.payload_json), '](pipeline://') > 0 OR instr(lower(m.payload_json), '](alma://') > 0)
  `;
  yield* sql`
    CREATE TRIGGER pipeline_queue_message_insert AFTER INSERT ON orchestration_v2_projection_messages
    WHEN NEW.streaming = 0 AND NEW.role IN ('user', 'assistant')
      AND (instr(lower(NEW.payload_json), '](pipeline://') > 0 OR instr(lower(NEW.payload_json), '](alma://') > 0)
    BEGIN
      INSERT OR IGNORE INTO pipeline_reference_index_queue VALUES (NEW.message_id, NEW.thread_id);
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_queue_message_update AFTER UPDATE OF payload_json, streaming, role
    ON orchestration_v2_projection_messages
    WHEN NEW.streaming = 0 AND (
      EXISTS (SELECT 1 FROM pipeline_reference_links WHERE message_id = NEW.message_id AND source = 'message')
      OR (NEW.role IN ('user', 'assistant')
        AND (instr(lower(NEW.payload_json), '](pipeline://') > 0 OR instr(lower(NEW.payload_json), '](alma://') > 0))
    )
    BEGIN
      INSERT OR IGNORE INTO pipeline_reference_index_queue VALUES (NEW.message_id, NEW.thread_id);
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_message AFTER DELETE ON orchestration_v2_projection_messages
    BEGIN
      DELETE FROM pipeline_reference_index_queue WHERE message_id = OLD.message_id;
      DELETE FROM pipeline_reference_links WHERE message_id = OLD.message_id AND source <> 'body';
      DELETE FROM pipeline_reference_links WHERE to_message_id = OLD.message_id;
      DELETE FROM pipeline_crystal_processed_anchors WHERE anchor_id = OLD.message_id;
      UPDATE pipeline_snippets SET message_id = NULL WHERE message_id = OLD.message_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_thread AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
    BEGIN
      DELETE FROM pipeline_reference_index_queue WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_reference_links WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_reference_links WHERE to_thread_id = NEW.thread_id;
      DELETE FROM pipeline_crystal_processed_anchors WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_crystal_bundles WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_snippets WHERE thread_id = NEW.thread_id;
      UPDATE pipeline_scratch_refs SET thread_id = NULL WHERE thread_id = NEW.thread_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_snippet AFTER DELETE ON pipeline_snippets
    BEGIN
      DELETE FROM pipeline_reference_links WHERE from_uri = 'pipeline://snippet/' || OLD.id;
      DELETE FROM pipeline_reference_links WHERE to_uri = 'pipeline://snippet/' || OLD.id;
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_crystal AFTER DELETE ON pipeline_crystals
    BEGIN
      DELETE FROM pipeline_reference_links WHERE from_uri = 'pipeline://crystal/' || OLD.id;
      DELETE FROM pipeline_reference_links WHERE to_uri = 'pipeline://crystal/' || OLD.id;
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_bundle AFTER DELETE ON pipeline_crystal_bundles
    BEGIN
      DELETE FROM pipeline_reference_links WHERE from_uri = 'pipeline://bundle/' || OLD.id;
      DELETE FROM pipeline_reference_links WHERE to_uri = 'pipeline://bundle/' || OLD.id;
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_scratch AFTER DELETE ON pipeline_scratch_refs
    BEGIN
      DELETE FROM pipeline_reference_links WHERE from_uri = 'pipeline://scratch/' || OLD.id;
      DELETE FROM pipeline_reference_links WHERE to_uri = 'pipeline://scratch/' || OLD.id;
    END
  `;
});
