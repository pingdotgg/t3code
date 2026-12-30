import * as Schema from "effect/Schema";

import { IsoDateTime } from "./baseSchemas.ts";

/** Design: docs/internals/25_problem-reports.md. */
export const ProblemReportKind = Schema.Literals([
  "crash",
  "hang",
  "backend-exit",
  "unclean-exit",
  "manual",
]);
export type ProblemReportKind = typeof ProblemReportKind.Type;

export const PROBLEM_NOTE_MAX_CHARS = 2000;

export const ProblemCrash = Schema.Struct({
  process: Schema.Literals(["main", "renderer", "backend"]),
  /** An Electron reason or exit signal: a short identifier, never free text. */
  reason: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,40}$/))),
  exitCode: Schema.NullOr(Schema.Int),
  /** Repo-relative `file:line` frames (`extractAppStackFrames`). */
  frames: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(20)),
});
export type ProblemCrash = typeof ProblemCrash.Type;

/** A problem the desktop app detected and spooled; its id is the report's id. */
export const DetectedProblem = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  kind: ProblemReportKind,
  occurredAt: IsoDateTime,
  crash: Schema.NullOr(ProblemCrash),
});
export type DetectedProblem = typeof DetectedProblem.Type;

export const ProblemReportSubmitInput = Schema.Struct({
  /** Stable across retries: a detected problem's id, or one the client made when the dialog opened. */
  reportId: Schema.String.check(Schema.isUUID()),
  note: Schema.String.check(Schema.isMaxLength(PROBLEM_NOTE_MAX_CHARS)),
  detected: Schema.NullOr(DetectedProblem),
  /** What the problem is about, when the person said so. The server adds that area's own log. */
  area: Schema.optionalKey(Schema.Literals(["tandem"])),
});
export type ProblemReportSubmitInput = typeof ProblemReportSubmitInput.Type;

/** `t3_report_problem`: what an agent sends when the user asks it to report a problem. */
export const ProblemReportToolInput = Schema.Struct({
  about: Schema.Literals(["tandem", "hub"]).annotate({
    description:
      "'tandem' for the voice assistant, its pill, bubbles, microphone, voice or clicks; 'hub' for anything else in The Hub.",
  }),
  note: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PROBLEM_NOTE_MAX_CHARS),
  ).annotate({
    description:
      "What went wrong, in the user's own words with speech slips tidied, e.g. 'Tandem keeps missing my first word'. Only what they said about the problem: nothing from the screen or other work.",
  }),
});
export type ProblemReportToolInput = typeof ProblemReportToolInput.Type;

export const ProblemReportSubmitResult = Schema.Struct({
  itemKey: Schema.String,
  itemUrl: Schema.String,
  /** False when the report was added as a comment to an item that already had the same problem. */
  created: Schema.Boolean,
  /** True when TruSphere already had this report id. */
  duplicate: Schema.Boolean,
});
export type ProblemReportSubmitResult = typeof ProblemReportSubmitResult.Type;

export const ProblemReportFailureReason = Schema.Literals([
  /** The `problemReportsEnabled` setting is off on this server. */
  "off",
  /** This server holds no usable TruSphere binding. */
  "not-connected",
  /** TruSphere's flag is off for this person. */
  "disabled",
  /** TruSphere has no project or writer configured. */
  "not-configured",
  "refused",
  "unreachable",
]);
export type ProblemReportFailureReason = typeof ProblemReportFailureReason.Type;

export class ProblemReportError extends Schema.TaggedError<ProblemReportError>()(
  "ProblemReportError",
  {
    reason: ProblemReportFailureReason,
    /** TruSphere's refusal code or HTTP status, when it answered. */
    code: Schema.optionalKey(Schema.String),
  },
) {
  override get message() {
    switch (this.reason) {
      case "off":
        return "Problem reports are turned off on this server.";
      case "not-connected":
        return "Connect to TruSphere in Settings to send problem reports.";
      case "disabled":
        return "Problem reports are not enabled for you in TruSphere yet.";
      case "not-configured":
        return "TruSphere is not set up to receive problem reports yet.";
      case "refused":
        return `TruSphere refused the report${this.code === undefined ? "" : ` (${this.code})`}.`;
      case "unreachable":
        return "TruSphere could not be reached. The report is kept; try again later.";
    }
  }
}
