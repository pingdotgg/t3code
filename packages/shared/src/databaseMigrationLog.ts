// The server logs these around pending migrations; the desktop reads them from its output tail,
// which keeps only the last few thousand characters, so each progress line also marks a running upgrade.
import type { DatabaseMigrationProgress } from "@t3tools/contracts/server";

export const DATABASE_MIGRATIONS_STARTED_MESSAGE = "Running database migrations";
export const DATABASE_MIGRATION_PROGRESS_MESSAGE = "Upgrading database";
export const DATABASE_MIGRATIONS_FINISHED_MESSAGE = "Migrations ran successfully";

/** Set on a server an SSH launch starts: the launch has a deadline, so it skips optional upgrades. */
export const SSH_LAUNCH_ENV = "T3CODE_SSH_LAUNCH";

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
