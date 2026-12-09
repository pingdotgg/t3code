// @effect-diagnostics nodeBuiltinImport:off -- SQLite exclusive locks are released by the OS when the holder dies.
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class PluginStateBusyError extends Schema.TaggedError<PluginStateBusyError>()(
  "PluginStateBusyError",
  { operation: Schema.String },
) {
  override get message() {
    return `Another Refresh plugin ${this.operation} is in progress. Try again when it finishes.`;
  }
}

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

/**
 * Holds an exclusive transaction on `lockPath` for the current scope. The file
 * never holds data and is never unlinked; the OS releases the lock when the
 * holder exits, even on SIGKILL, so a crashed process never blocks the next one.
 */
export const holdPluginStateLock = (
  lockPath: string,
  options: { readonly operation: string; readonly busyTimeoutMs: number },
) =>
  Effect.acquireRelease(
    Effect.suspend(() => {
      const db = new NodeSqlite.DatabaseSync(lockPath);
      try {
        db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs}; BEGIN EXCLUSIVE;`);
        return Effect.succeed(db);
      } catch (cause) {
        db.close();
        return isSqliteBusy(cause)
          ? Effect.fail(new PluginStateBusyError({ operation: options.operation }))
          : Effect.die(cause);
      }
    }),
    (db) => Effect.sync(() => db.close()),
  );
