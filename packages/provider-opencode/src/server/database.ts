import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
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
    const home = (yield* HostProcess.isWindows) ? environment.USERPROFILE : environment.HOME;
    const dataHome =
      environment.XDG_DATA_HOME?.trim() ||
      path.join(home?.trim() || homeDirectory, ".local", "share");
    const database = path.resolve(dataHome, "opencode", file);
    if (!(yield* fileSystem.exists(database))) {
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
      catch: () => "unknown" as const,
    });
  },
  Effect.orElseSucceed(() => "unknown" as const),
);
