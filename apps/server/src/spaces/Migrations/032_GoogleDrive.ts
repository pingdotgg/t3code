import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

// No tokens here: client credentials and refresh tokens live in ServerSecretStore.
export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`CREATE TABLE spaces_drive_accounts (
    account_id TEXT PRIMARY KEY NOT NULL,
    label TEXT NOT NULL,
    needs_reconnect INTEGER NOT NULL DEFAULT 0 CHECK (needs_reconnect IN (0,1)),
    changes_page_token TEXT,
    created_at TEXT NOT NULL
  )`;
  // No account foreign key: links outlive a disconnect and resume when that account returns.
  // Trashing a page keeps its link; a permanent purge deletes the page row and cascades.
  yield* sql`CREATE TABLE spaces_drive_links (
    page_id TEXT PRIMARY KEY NOT NULL REFERENCES spaces_pages(page_id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    file_id TEXT NOT NULL UNIQUE,
    web_view_url TEXT NOT NULL,
    revision_id TEXT,
    tab_id TEXT,
    pause_reason TEXT,
    guard TEXT CHECK (guard IS NULL OR json_valid(guard)),
    last_synced_at TEXT,
    pending_images TEXT CHECK (pending_images IS NULL OR json_valid(pending_images)),
    pending_base TEXT CHECK (pending_base IS NULL OR json_valid(pending_base)),
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX spaces_drive_links_by_account ON spaces_drive_links(account_id, page_id)`;
  // block_id has no foreign key: the base must remember blocks deleted since the last sync.
  yield* sql`CREATE TABLE spaces_drive_base_blocks (
    page_id TEXT NOT NULL REFERENCES spaces_drive_links(page_id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    block_id TEXT NOT NULL,
    element TEXT NOT NULL CHECK (json_valid(element)),
    hash TEXT NOT NULL,
    deeper INTEGER,
    asset_id TEXT,
    gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0,1)),
    opaque INTEGER NOT NULL DEFAULT 0 CHECK (opaque IN (0,1)),
    PRIMARY KEY (page_id, position),
    UNIQUE (page_id, block_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE spaces_drive_conflicts (
    page_id TEXT NOT NULL REFERENCES spaces_drive_links(page_id) ON DELETE CASCADE,
    block_id TEXT NOT NULL,
    conflict_id TEXT NOT NULL UNIQUE,
    spaces_element TEXT CHECK (spaces_element IS NULL OR json_valid(spaces_element)),
    google_element TEXT CHECK (google_element IS NULL OR json_valid(google_element)),
    can_keep_spaces INTEGER NOT NULL CHECK (can_keep_spaces IN (0,1)),
    PRIMARY KEY (page_id, block_id)
  ) WITHOUT ROWID`;
});
