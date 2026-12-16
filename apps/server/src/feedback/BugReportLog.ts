import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { scrubFeedbackText } from "./scrubFeedback.ts";

const LINES = 40;
const LINE_CHARS = 300;

/** The last non-empty lines, each scrubbed and capped on its own so one long span cannot crowd out the rest. */
export function scrubLogTail(raw: string, maxLines = LINES): string[] {
  return raw
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .slice(-maxLines)
    .map((line) => scrubFeedbackText(line, [], LINE_CHARS).text);
}

export const readBugReportLog = Effect.fn("BugReportLog.read")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  // A missing or unreadable log is an empty report, not an error.
  const raw = yield* fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  return { lines: scrubLogTail(raw) };
});
