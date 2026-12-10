// @effect-diagnostics nodeBuiltinImport:off - Uses readonly node:sqlite inspection to distinguish OpenCode 1 and 2 databases.
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export type OpenCodeDatabaseGeneration = "v1" | "v2" | "absent" | "unknown";

export const resolveOpenCodeDatabasePath = Effect.fn("resolveOpenCodeDatabasePath")(function* (
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const databaseFile = environment.OPENCODE_DB?.trim() || "opencode.db";
  if (databaseFile === ":memory:") return null;
  const dataHome =
    environment.XDG_DATA_HOME?.trim() ||
    pathService.join(
      environment.HOME?.trim() || environment.USERPROFILE?.trim() || homeDirectory,
      ".local",
      "share",
    );
  const resolvedDb = pathService.resolve(dataHome, "opencode", databaseFile);
  let current = resolvedDb;
  const pendingSegments: Array<string> = [];
  while (true) {
    const canonical = yield* fileSystem.realPath(current).pipe(Effect.option);
    if (Option.isSome(canonical)) {
      return pendingSegments.length === 0
        ? canonical.value
        : pathService.join(canonical.value, ...pendingSegments.toReversed());
    }
    const parent = pathService.dirname(current);
    if (parent === current) {
      return resolvedDb;
    }
    pendingSegments.push(pathService.basename(current));
    current = parent;
  }
});

export const detectOpenCodeDatabaseGeneration = Effect.fn("detectOpenCodeDatabaseGeneration")(
  function* (databasePath: string | null) {
    if (databasePath === null) return "absent" as OpenCodeDatabaseGeneration;
    const fileSystem = yield* FileSystem.FileSystem;
    const statResult = yield* fileSystem.stat(databasePath).pipe(
      Effect.map(() => "exists" as const),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("absent" as const),
      ),
      Effect.orElseSucceed(() => "unknown" as const),
    );
    if (statResult !== "exists") return statResult as OpenCodeDatabaseGeneration;
    return yield* Effect.try({
      try: (): OpenCodeDatabaseGeneration => {
        const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
        try {
          database.exec("PRAGMA busy_timeout = 100");
          const rows = database
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as ReadonlyArray<{ readonly name?: unknown }>;
          const tables = new Set(
            rows.map((row) => row.name).filter((name): name is string => typeof name === "string"),
          );
          if (
            tables.has("session_v2") ||
            tables.has("session_message") ||
            tables.has("credential")
          ) {
            return "v2";
          }
          if (tables.has("message") || tables.has("session")) {
            return "v1";
          }
          return tables.size === 0 ? "absent" : "unknown";
        } finally {
          database.close();
        }
      },
      catch: () => "unknown" as OpenCodeDatabaseGeneration,
    }).pipe(Effect.orElseSucceed((): OpenCodeDatabaseGeneration => "unknown"));
  },
);
