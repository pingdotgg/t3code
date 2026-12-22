import * as NodeSqlite from "node:sqlite";

const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;

/**
 * A marker only matters while its proof can pass the time check (about 10 minutes for DPoP, 7 for
 * cloud proofs). After that, the time check rejects a replay by itself.
 */
const REPLAY_MARKER_MAX_AGE_MS = DAY_MS;
export const REPLAY_MARKER_DATABASE_NAME = "replay-markers.sqlite";

export interface ReplayMarkerStore {
  /** Records every name. True only when none was recorded before, by this server or another. */
  readonly consume: (names: ReadonlyArray<string>, nowMs: number) => boolean;
  /** Before this, markers written as single files by an older server can still matter. */
  readonly legacyFilesMatterUntilMs: number;
  readonly close: () => void;
}

/**
 * One WAL database for every proof: a marker costs a page in the log instead of a file, and the
 * primary key refuses a second use whichever server process or store instance asks.
 */
export function openReplayMarkerStore(databasePath: string, nowMs: number): ReplayMarkerStore {
  const database = new NodeSqlite.DatabaseSync(databasePath);
  // These statements run on the server's thread. Only another server process on this directory
  // could hold the lock, so a proof fails soon instead of stalling every request behind it.
  database.exec(
    "PRAGMA busy_timeout = 250; PRAGMA page_size = 1024; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
  );
  database.exec("BEGIN IMMEDIATE");
  database.exec(
    "CREATE TABLE IF NOT EXISTS markers (name TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) WITHOUT ROWID",
  );
  // The creation time, in minutes: a restart soon after the upgrade still honours older files.
  const version = database.prepare("PRAGMA user_version").get() as { user_version: number };
  const createdAtMinutes = version.user_version || Math.max(1, Math.floor(nowMs / 60_000));
  if (version.user_version === 0) database.exec(`PRAGMA user_version = ${createdAtMinutes}`);
  database.exec("COMMIT");

  const insert = database.prepare("INSERT OR IGNORE INTO markers (name, expires_at) VALUES (?, ?)");
  const expire = database.prepare("DELETE FROM markers WHERE expires_at <= ?");
  let nextExpiryMs = nowMs;
  return {
    legacyFilesMatterUntilMs: createdAtMinutes * 60_000 + HOUR_MS,
    consume: (names, now) => {
      database.exec("BEGIN IMMEDIATE");
      try {
        if (now >= nextExpiryMs) {
          expire.run(now);
          nextExpiryMs = now + HOUR_MS;
        }
        let unused = true;
        for (const name of names) {
          if (insert.run(name, now + REPLAY_MARKER_MAX_AGE_MS).changes === 0) unused = false;
        }
        database.exec("COMMIT");
        return unused;
      } catch (cause) {
        database.exec("ROLLBACK");
        throw cause;
      }
    },
    close: () => database.close(),
  };
}
