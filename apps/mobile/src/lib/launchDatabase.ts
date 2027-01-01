import type { SQLiteDatabase } from "expo-sqlite";

const DATABASE_NAME = "t3code-client.db";

let launchOpen: Promise<SQLiteDatabase> | undefined;

// Node tests that import this module must never load expo-sqlite, so it loads on call.
function open(): Promise<SQLiteDatabase> {
  try {
    const SQLite = require("expo-sqlite") as typeof import("expo-sqlite");
    return SQLite.openDatabaseAsync(DATABASE_NAME);
  } catch {
    return import("expo-sqlite").then((SQLite) => SQLite.openDatabaseAsync(DATABASE_NAME));
  }
}

/** For the start of a launch; see `startLaunchReads`. */
export function startOpeningClientDatabase(): void {
  launchOpen = open();
  launchOpen.catch(() => undefined);
}

/** Takes the database the launch opened, or opens it. */
export function openClientDatabase(): Promise<SQLiteDatabase> {
  const opened = launchOpen;
  launchOpen = undefined;
  return opened === undefined ? open() : opened.catch(open);
}

// Metro only: Node has no `require` here, and the caller then goes without the rows.
export const openClientDatabaseSync = () =>
  (require("expo-sqlite") as typeof import("expo-sqlite")).openDatabaseSync(DATABASE_NAME);
