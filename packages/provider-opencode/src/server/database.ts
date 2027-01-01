import * as NodeSqlite from "node:sqlite";

import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const openCodeDatabasePath = Effect.fn("openCodeDatabasePath")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const windows = yield* HostProcess.isWindows;
  const read = (name: string) =>
    windows
      ? Object.entries(environment).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : environment[name];
  const file = read("OPENCODE_DB") || "opencode.db";
  if (file === ":memory:") return null;
  const path = yield* Path.Path;
  const home = read(windows ? "USERPROFILE" : "HOME");
  const dataHome =
    read("XDG_DATA_HOME") ||
    path.join(home || (yield* HostProcess.HomeDirectory), ".local", "share");
  // OpenCode's SQLite runtime trims the resolved path, preserving spaces inside it.
  const database = path.resolve(dataHome, "opencode", file).trimEnd();
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(database).pipe(Effect.orElseSucceed(() => database));
});

export const detectOpenCodeDatabaseGeneration = Effect.fn("detectOpenCodeDatabaseGeneration")(
  function* (environment: ProviderInstanceEnvironment | undefined) {
    // The installer has no resolved secrets. Merging first would silently drop a database override.
    const windows = yield* HostProcess.isWindows;
    const pathVariables = ["OPENCODE_DB", "XDG_DATA_HOME", windows ? "USERPROFILE" : "HOME"];
    const unresolved = environment?.some(
      ({ name, value }) =>
        typeof value !== "string" && pathVariables.includes(windows ? name.toUpperCase() : name),
    );
    if (unresolved) return "unknown" as const;
    const database = yield* openCodeDatabasePath(
      yield* mergeProviderInstanceEnvironment(environment),
    );
    const fileSystem = yield* FileSystem.FileSystem;
    if (database === null || !(yield* fileSystem.exists(database))) {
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
          // OpenCode 1.19 also creates a credential table. Only v2 writes session_v2.
          if (tables.has("session_v2")) return "v2" as const;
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
