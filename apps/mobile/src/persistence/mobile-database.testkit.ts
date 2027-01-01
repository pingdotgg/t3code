import type { SQLiteDatabase } from "expo-sqlite";

type SqlValue = string | number | null;

/**
 * An `expo-sqlite` database over Node's SQLite. `queries` collects what it reads. A write whose SQL
 * `hold` returns a promise for runs once that settles, as on a native thread that falls behind.
 */
export async function makeSqliteTestDatabase(
  options: {
    readonly queries?: Array<string>;
    readonly hold?: (sql: string) => Promise<unknown> | undefined;
  } = {},
) {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA user_version = 1");
  const database = {
    execAsync: async (sql: string) => {
      sqlite.exec(sql);
    },
    runAsync: async (sql: string, ...args: Array<SqlValue>) => {
      await options.hold?.(sql);
      return sqlite.prepare(sql).run(...args);
    },
    getFirstAsync: async (sql: string, ...args: Array<SqlValue>) => {
      options.queries?.push(sql);
      return sqlite.prepare(sql).get(...args);
    },
    getAllAsync: async (sql: string, ...args: Array<SqlValue>) => {
      options.queries?.push(sql);
      return sqlite.prepare(sql).all(...args);
    },
    withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
      await run(database);
    },
    closeAsync: async () => {
      sqlite.close();
    },
  };
  return {
    sqlite,
    database: database as unknown as SQLiteDatabase,
    /** For `readHomeRowsSync`, which opens the same database itself. */
    openSync: () => ({
      getAllSync: ((sql: string, ...args: Array<SqlValue>) =>
        sqlite.prepare(sql).all(...args)) as never,
      closeAsync: async () => {},
    }),
  };
}
