/**
 * Pure parts of reading the daily-update skill's saved output.
 *
 * @module workSignals/dailyUpdates.logic
 */

export const DAILY_DATE = /^\d{4}-\d{2}-\d{2}$/u;

/** `output.directory` from the skill's config.json, `~` expanded; null when it is not set. */
export function outputDirectoryFrom(configText: string, homeDirectory: string): string | null {
  let config: unknown;
  try {
    config = JSON.parse(configText);
  } catch {
    return null;
  }
  const output =
    typeof config === "object" && config !== null ? (config as { output?: unknown }).output : null;
  const directory =
    typeof output === "object" && output !== null
      ? (output as { directory?: unknown }).directory
      : null;
  if (typeof directory !== "string" || directory.trim().length === 0) return null;
  const trimmed = directory.trim();
  return trimmed === "~" || trimmed.startsWith("~/")
    ? `${homeDirectory}${trimmed.slice(1)}`
    : trimmed;
}

/** The days a folder holds an update for (`<date>.md`), newest first. */
export function savedDates(fileNames: ReadonlyArray<string>): ReadonlyArray<string> {
  return fileNames
    .flatMap((name) => {
      const date = name.endsWith(".md") ? name.slice(0, -3) : "";
      return DAILY_DATE.test(date) ? [date] : [];
    })
    .toSorted((left, right) => right.localeCompare(left));
}
