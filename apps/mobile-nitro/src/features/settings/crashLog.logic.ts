import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

export interface StartupCrashRecord {
  readonly timestamp: number;
  readonly description: string;
  readonly frames: ReadonlyArray<string>;
  readonly detail: string;
}

export const CRASH_LOG_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 50;

const StartupCrashRecordSchema = Schema.Struct({
  timestamp: Schema.Number,
  description: Schema.String,
  frames: Schema.Array(Schema.String),
  detail: Schema.String,
});

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isCrashRecord = Schema.is(StartupCrashRecordSchema);

export function compactFrame(line: string): string {
  const trimmed = line.trim();
  const match = /^at (.+?) \((.*)\)$/.exec(trimmed);
  if (!match) return trimmed.startsWith("at ") ? trimmed.slice(3) : trimmed;
  const [, name = "", location = ""] = match;
  const file = location.slice(location.lastIndexOf("/") + 1);
  return location === "<anonymous>" ? name : `${name} (${file})`;
}

export function createStartupCrashRecord(
  error: unknown,
  componentStack?: string,
  now = Date.now(),
): StartupCrashRecord {
  const description = error instanceof Error ? Error.prototype.toString.call(error) : String(error);
  const errorStack = error instanceof Error ? (error.stack ?? "") : "";
  const rawStack = [errorStack, componentStack ?? ""]
    .filter((part) => part.trim().length > 0)
    .join("\n");
  const lines = rawStack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "));
  const frames = lines.map(compactFrame);
  const stackHasHeader = errorStack === description || errorStack.startsWith(`${description}\n`);
  const detailParts = stackHasHeader ? [rawStack] : [description, rawStack];
  const detail = detailParts.filter((part) => part.trim().length > 0).join("\n");
  return { timestamp: now, description, frames, detail };
}

export function pruneStartupCrashRecords(
  records: ReadonlyArray<StartupCrashRecord>,
  now = Date.now(),
): ReadonlyArray<StartupCrashRecord> {
  const cutoff = now - CRASH_LOG_WINDOW_MS;
  return records
    .filter((record) => Number.isFinite(record.timestamp) && record.timestamp >= cutoff)
    .toSorted((left, right) => right.timestamp - left.timestamp)
    .slice(0, MAX_RECORDS);
}

export function decodeStartupCrashRecords(
  raw: string | undefined,
  now = Date.now(),
): ReadonlyArray<StartupCrashRecord> {
  if (raw === undefined) return [];
  const parsed = decodeJson(raw);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) return [];
  return pruneStartupCrashRecords(parsed.value.filter(isCrashRecord), now);
}

export function encodeStartupCrashRecords(records: ReadonlyArray<StartupCrashRecord>): string {
  return JSON.stringify(records);
}

export function formatStartupCrashReport(
  records: ReadonlyArray<StartupCrashRecord>,
  app: { readonly version: string; readonly build?: string },
): string {
  const header = app.build
    ? `base-layer ${app.version} (${app.build})`
    : `base-layer ${app.version}`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- crash report text shared with maintainers
  if (records.length === 0) return `${header}\nNo startup crashes recorded.`;
  return [
    header,
    ...records.map(
      (record) => `\n--- ${new Date(record.timestamp).toISOString()} ---\n${record.detail}`,
    ),
  ].join("\n");
}
