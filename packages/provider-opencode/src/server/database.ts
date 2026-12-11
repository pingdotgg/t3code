// @effect-diagnostics nodeBuiltinImport:off - Effect has no SQLite reader; this opens the file read-only.
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Which OpenCode wrote the database an OpenCode started with `environment` would open. */
export const detectOpenCodeDatabaseGeneration = Effect.fn("detectOpenCodeDatabaseGeneration")(
  function* (environment: NodeJS.ProcessEnv, homeDirectory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = environment.OPENCODE_DB?.trim() || "opencode.db";
    if (file === ":memory:") return "absent" as const;
    const dataHome =
      environment.XDG_DATA_HOME?.trim() ||
      path.join(environment.HOME?.trim() || homeDirectory, ".local", "share");
    const database = path.resolve(dataHome, "opencode", file);
    if (!(yield* fileSystem.exists(database).pipe(Effect.orElseSucceed(() => false)))) {
      return "absent" as const;
    }
    return yield* Effect.try({
      try: () => {
        const sqlite = new NodeSqlite.DatabaseSync(database, { readOnly: true });
        try {
          const tables = new Set(
            sqlite
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
              .all()
              .map((row) => row.name),
          );
          // OpenCode 2 adds these tables when it converts an OpenCode 1 database.
          if (tables.has("session_v2") || tables.has("credential")) return "v2" as const;
          return tables.has("session") ? ("v1" as const) : ("absent" as const);
        } finally {
          sqlite.close();
        }
      },
      // Locked or unreadable: the caller treats it as not OpenCode 1.
      catch: () => "unknown" as const,
    }).pipe(Effect.orElseSucceed(() => "unknown" as const));
  },
);
