/**
 * What of the local log files leaves the machine in a problem report: an allow-list of fields
 * per file, never a scrubbed copy of the whole line (docs/internals/25_problem-reports.md).
 */
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { ProblemCrash, ProblemReportKind } from "@t3tools/contracts/problemReports";
import { scrubErrorTag, scrubFeedbackText } from "@t3tools/shared/telemetryScrub";

export const LOG_WINDOW_MS = 15 * 60_000;
/**
 * All excerpts together, as bytes inside the JSON body: TruSphere refuses bodies over 1 MB, and
 * the rest of a report (a 2000-character note, frames, headers) fits in what is left.
 */
export const LOGS_MAX_BYTES = 700 * 1024;
/** Successful spans quicker than this are counted, not listed. */
const QUICK_SPAN_MS = 100;
const CAUSE_MAX_CHARS = 300;
const utf8 = new TextEncoder();

/** A line's bytes once its excerpt is a JSON string: escaped, UTF-8, plus its `\\n` separator. */
export const encodedBytes = (line: string) => utf8.encode(JSON.stringify(line)).length;

export const REPORT_LOG_FILES = [
  "server.trace.ndjson",
  "desktop.trace.ndjson",
  "event-loop-stalls.ndjson",
  "renderer-history.ndjson",
] as const;
export type ReportLogFile = (typeof REPORT_LOG_FILES)[number];

export interface LogWindow {
  readonly from: number;
  readonly to: number;
}

export interface ProjectedLog {
  readonly lines: ReadonlyArray<string>;
  readonly droppedQuick: number;
  /** Older lines were left out to fit the share. */
  readonly cut: boolean;
}

type Row = Record<string, unknown>;

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const nanosToMillis = (value: unknown): number | undefined => {
  if (typeof value !== "string" || !/^\d{1,25}$/u.test(value)) return undefined;
  return Number(BigInt(value) / 1_000_000n);
};

const spanName = (value: unknown) =>
  typeof value === "string" ? scrubFeedbackText(value, [], 120).text : undefined;

const projectSpan = (row: Row, sensitive: ReadonlyArray<string>) => {
  if (row.type !== "effect-span") return undefined;
  const t = nanosToMillis(row.startTimeUnixNano);
  if (t === undefined) return undefined;
  const exit = (row.exit ?? {}) as Row;
  const tag = typeof exit._tag === "string" ? scrubErrorTag(exit._tag) : "Unknown";
  const ms = finite(row.durationMs) ? Math.round(row.durationMs * 10) / 10 : undefined;
  const quick = tag === "Success" && (ms === undefined || ms < QUICK_SPAN_MS);
  const out: Row = { t, span: spanName(row.name), ms, exit: tag };
  if (tag !== "Success" && typeof exit.cause === "string") {
    out.error = scrubErrorTag(exit.cause.split(":", 1)[0]?.trim());
    out.cause = scrubFeedbackText(exit.cause, sensitive, CAUSE_MAX_CHARS).text;
  }
  return { t, out, quick };
};

const projectStall = (row: Row) => {
  const t = typeof row.time === "string" ? Date.parse(row.time) : Number.NaN;
  if (!Number.isFinite(t)) return undefined;
  const out: Row = { t };
  for (const [key, value] of Object.entries(row)) if (finite(value)) out[key] = value;
  return { t, out, quick: false };
};

const RENDERER_TEXT_FIELDS = ["event", "surface", "reason"] as const;

const projectRenderer = (row: Row) => {
  if (!finite(row.timestampUnixMs)) return undefined;
  const t = row.timestampUnixMs;
  const out: Row = { t };
  for (const key of RENDERER_TEXT_FIELDS) {
    const value = row[key];
    if (typeof value === "string" && /^[A-Za-z0-9_-]{1,40}$/u.test(value)) out[key] = value;
  }
  if (finite(row.exitCode)) out.exitCode = row.exitCode;
  const memory = (row.memory ?? {}) as Row;
  if (finite(memory.workingSetBytes)) out.workingSetBytes = memory.workingSetBytes;
  if (finite(memory.peakWorkingSetBytes)) out.peakWorkingSetBytes = memory.peakWorkingSetBytes;
  // Samples arrive every few seconds; only lifecycle events say what happened.
  return { t, out, quick: row.event === "sample" };
};

/** One log file's lines inside the window, projected to their allow-listed fields. */
export function projectLogFile(
  file: ReportLogFile,
  text: string,
  window: LogWindow,
  sensitive: ReadonlyArray<string>,
  maxBytes = LOGS_MAX_BYTES,
): ProjectedLog {
  const kept: Array<{ readonly t: number; readonly line: string }> = [];
  let droppedQuick = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    let row: Row;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) continue;
      row = parsed as Row;
    } catch {
      continue;
    }
    const projected =
      file === "event-loop-stalls.ndjson"
        ? projectStall(row)
        : file === "renderer-history.ndjson"
          ? projectRenderer(row)
          : projectSpan(row, sensitive);
    if (projected === undefined) continue;
    if (projected.t < window.from || projected.t > window.to) continue;
    if (projected.quick) {
      droppedQuick += 1;
      continue;
    }
    kept.push({ t: projected.t, line: JSON.stringify(projected.out) });
  }
  kept.sort((a, b) => a.t - b.t);
  const lines: Array<string> = [];
  let size = 0;
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const line = kept[index]!.line;
    const bytes = encodedBytes(line);
    if (size + bytes > maxBytes) break;
    lines.push(line);
    size += bytes;
  }
  lines.reverse();
  return { lines, droppedQuick, cut: lines.length < kept.length };
}

/**
 * Groups repeats of one problem: kind, process, reason and the top five app frames without line
 * numbers, so one crash across versions is one item. Null for manual reports, which never group.
 */
export function problemSignature(
  kind: ProblemReportKind,
  crash: ProblemCrash | null,
): string | null {
  if (kind === "manual") return null;
  const frames = (crash?.frames ?? []).slice(0, 5).map((frame) => frame.replace(/:\d+$/u, ""));
  const input = [kind, crash?.process ?? "", crash?.reason ?? "", ...frames].join("|");
  return bytesToHex(sha256(new TextEncoder().encode(input))).slice(0, 32);
}

/** An excerpt as sent: a header line saying what was left out, then the projected lines. */
export function logExcerptText(file: ReportLogFile, projected: ProjectedLog): string {
  const header = JSON.stringify({
    file,
    quickSuccessfulOmitted: projected.droppedQuick,
    olderCut: projected.cut,
  });
  return [header, ...projected.lines].join("\n");
}

/** A report id made from what the report is, so sending the same one again never files a second item. */
export const reportIdOf = (parts: ReadonlyArray<string>): string => {
  const hex = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(parts))));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
