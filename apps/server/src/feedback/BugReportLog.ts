import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeOS from "node:os";

import { scrubFeedbackText } from "./scrubFeedback.ts";

const LINES = 40;
const LINE_CHARS = 300;

function failureLine(line: string): string | null {
  if (!line.includes('"Failure"') && !line.includes('"code":"2"')) return null;
  let span: unknown;
  try {
    span = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof span !== "object" || span === null) return null;
  const { name, startTimeUnixNano, exit, status } = span as {
    name?: unknown;
    startTimeUnixNano?: unknown;
    exit?: { _tag?: unknown; cause?: unknown };
    status?: { code?: unknown; message?: unknown };
  };
  const reason =
    exit?._tag === "Failure" && typeof exit.cause === "string"
      ? exit.cause
      : status?.code === "2" && typeof status.message === "string"
        ? status.message
        : null;
  if (reason === null) return null;
  const nanos = typeof startTimeUnixNano === "string" ? Number(startTimeUnixNano) : NaN;
  const time = Number.isFinite(nanos) ? DateTime.formatIso(DateTime.makeUnsafe(nanos / 1e6)) : "?";
  return `${time} ${typeof name === "string" ? name : "span"}: ${reason.split("\n")[0]}`;
}

/** The newest failed spans as one-line summaries, each scrubbed: raw spans are mostly noise from the dialog's own requests. */
export function scrubLogTail(
  raw: string,
  maxLines = LINES,
  sensitive: ReadonlyArray<string> = [],
): string[] {
  const failures: string[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const summary = failureLine(line);
    if (summary !== null) failures.push(summary);
  }
  return failures
    .slice(-maxLines)
    .map((line) => scrubFeedbackText(line, sensitive, LINE_CHARS).text);
}

export const readBugReportLog = Effect.fn("BugReportLog.read")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  // A missing or unreadable log is an empty report, not an error.
  const raw = yield* fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  return {
    lines: scrubLogTail(raw, LINES, [
      NodeOS.homedir(),
      NodeOS.userInfo().username,
      NodeOS.hostname(),
    ]),
  };
});
