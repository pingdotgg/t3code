// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fork-only synchronous SQLite store follows FleetIndexDb.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path of the separate organizer store.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import { WorkstreamBrief, WorkstreamPlacement, type WorkstreamActivity } from "@t3tools/contracts";

const decodePlacement = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamPlacement));
const decodeBrief = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamBrief));
export class WorkstreamDb {
  readonly #db: NodeSqlite.DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    this.#db = new NodeSqlite.DatabaseSync(path);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS placements (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS briefs (name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS attempts (key TEXT PRIMARY KEY, attempted_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, token TEXT NOT NULL, expires REAL NOT NULL);`);
  }
  close() {
    this.#db.close();
  }
  placements() {
    return this.#db
      .prepare("SELECT value FROM placements")
      .all()
      .map((r) => decodePlacement(r.value));
  }
  savePlacement(value: WorkstreamPlacement) {
    this.#db
      .prepare(
        "INSERT INTO placements VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify([value.environmentId, value.threadId]), JSON.stringify(value));
  }
  brief(name: string): WorkstreamBrief | null {
    const row = this.#db.prepare("SELECT value FROM briefs WHERE name=?").get(name);
    return row?.value ? decodeBrief(row.value) : null;
  }
  saveBrief(brief: WorkstreamBrief) {
    this.#db
      .prepare(
        "INSERT INTO briefs VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
      )
      .run(brief.name, JSON.stringify(brief));
  }
  claim(key: string, token: string, now: number, activity?: WorkstreamActivity, refresh = false) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const lease = this.#db.prepare("SELECT expires FROM leases WHERE key=?").get(key);
      const brief = activity ? this.brief(key) : null;
      const attempt = this.#db.prepare("SELECT attempted_at FROM attempts WHERE key=?").get(key);
      const floor =
        !refresh && attempt && now - Number(attempt.attempted_at) < (activity ? 600_000 : 120_000);
      const duplicate =
        brief &&
        !refresh &&
        (JSON.stringify(brief.activity) === JSON.stringify(activity) ||
          now - brief.writtenAt < 600_000);
      if ((lease && Number(lease.expires) > now) || duplicate || floor) {
        this.#db.exec("COMMIT");
        return false;
      }
      this.#db
        .prepare(
          "INSERT INTO leases VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET token=excluded.token, expires=excluded.expires",
        )
        .run(key, token, now + 300_000);
      this.#db
        .prepare(
          "INSERT INTO attempts VALUES (?,?) ON CONFLICT(key) DO UPDATE SET attempted_at=excluded.attempted_at",
        )
        .run(key, now);
      this.#db.exec("COMMIT");
      return true;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  release(key: string, token: string) {
    this.#db.prepare("DELETE FROM leases WHERE key=? AND token=?").run(key, token);
  }
}
