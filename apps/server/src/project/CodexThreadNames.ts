import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";

export const CODEX_STATE_DATABASE = "state_5.sqlite";
const MAX_CODEX_THREAD_NAME_ROWS = 100_000;

export const readCodexDesktopThreadNames = Effect.fn("readCodexDesktopThreadNames")(
  (databasePath: string) =>
    Effect.sync(() => {
      try {
        using database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
        database.exec("PRAGMA busy_timeout = 100");
        const names = new Map<string, string>();
        // Codex's title column can hold the original prompt even after a user renames the chat.
        const rows = database
          .prepare("SELECT id, name FROM threads WHERE name <> '' ORDER BY rowid DESC LIMIT ?")
          .iterate(MAX_CODEX_THREAD_NAME_ROWS);
        for (const { id, name } of rows) {
          if (typeof id !== "string" || typeof name !== "string") continue;
          const trimmed = name.trim();
          if (trimmed.length > 0) names.set(id, trimmed);
        }
        return names;
      } catch {
        return new Map<string, string>();
      }
    }),
);
