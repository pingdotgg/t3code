// The server logs these around pending migrations; the desktop reads them from its output tail,
// which keeps only the last few thousand characters, so each progress line also marks a running upgrade.
import type { DatabaseMigrationProgress } from "@t3tools/contracts/server";

export const DATABASE_MIGRATIONS_STARTED_MESSAGE = "Running database migrations";
export const DATABASE_MIGRATION_PROGRESS_MESSAGE = "Upgrading database";
export const DATABASE_MIGRATIONS_FINISHED_MESSAGE = "Migrations ran successfully";

export const databaseDiskFullMessage = (dbPath: string) =>
  `The disk is too full to upgrade the T3 Code database at ${dbPath}, so T3 Code cannot start. Your data is still there. To recover, free some space on that disk and on the disk that holds temporary files, then start T3 Code again. The upgrade continues where it stopped.`;

export const databaseDamagedMessage = (dbPath: string) =>
  `The T3 Code database at ${dbPath} is damaged or is not a SQLite database, so T3 Code cannot start. To recover, quit T3 Code, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. T3 Code creates a new database on the next start.`;

/** The sentence the server printed when it could not open or upgrade its database. */
export function databaseStartupFailure(output: string): string | undefined {
  for (const message of [databaseDiskFullMessage, databaseDamagedMessage]) {
    const [head = "", tail = ""] = message("\n").split("\n");
    const start = output.lastIndexOf(head);
    const end = output.indexOf(tail, start);
    if (start !== -1 && end !== -1) return output.slice(start, end + tail.length);
  }
  return undefined;
}

const LONG_STEP_SUFFIX = ", long step";

export function formatDatabaseMigrationProgress(progress: DatabaseMigrationProgress): string {
  const suffix = progress.long ? LONG_STEP_SUFFIX : "";
  return `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${progress.current} of ${progress.total}${suffix})`;
}

export function isRunningDatabaseMigrations(output: string): boolean {
  return (
    Math.max(
      output.lastIndexOf(DATABASE_MIGRATIONS_STARTED_MESSAGE),
      output.lastIndexOf(DATABASE_MIGRATION_PROGRESS_MESSAGE),
    ) > output.lastIndexOf(DATABASE_MIGRATIONS_FINISHED_MESSAGE)
  );
}

export function databaseMigrationProgress(
  output: string,
  previous: DatabaseMigrationProgress | null = null,
): DatabaseMigrationProgress | null {
  if (!isRunningDatabaseMigrations(output)) {
    return output.includes(DATABASE_MIGRATIONS_FINISHED_MESSAGE) ? null : previous;
  }
  const start = output.lastIndexOf(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  const step = output.lastIndexOf(DATABASE_MIGRATION_PROGRESS_MESSAGE);
  if (step < start) return null;
  const end = output.indexOf("\n", step);
  const line = output.slice(step, end === -1 ? undefined : end);
  const match =
    /^Upgrading database \((\d+) of (\d+)(, long step)?\)/.exec(line) ??
    /(?:progress=|"progress"\s*:\s*)"(\d+) of (\d+)"/.exec(line);
  if (!match) return previous;
  const current = Number(match[1]);
  const total = Number(match[2]);
  return Number.isSafeInteger(current) &&
    Number.isSafeInteger(total) &&
    current > 0 &&
    current <= total
    ? { current, total, ...(match[3] === LONG_STEP_SUFFIX ? { long: true } : {}) }
    : previous;
}
