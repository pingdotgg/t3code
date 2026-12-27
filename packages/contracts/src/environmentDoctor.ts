// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DoctorCheckCategory = Schema.Literals([
  "agents",
  "vcs",
  "network",
  "mobile",
  "runtime",
]);
export type DoctorCheckCategory = typeof DoctorCheckCategory.Type;
export const DoctorCheckStatus = Schema.Literals(["ok", "warning", "error", "skipped"]);
export type DoctorCheckStatus = typeof DoctorCheckStatus.Type;

export const DoctorFixAction = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: Schema.String,
  description: Schema.String,
  command: Schema.String,
  kind: Schema.Literals(["run-command", "open-settings", "copy-command"]),
  requiresConfirmation: Schema.Boolean,
});
export type DoctorFixAction = typeof DoctorFixAction.Type;

export const DoctorCheckResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  category: DoctorCheckCategory,
  title: Schema.String,
  status: DoctorCheckStatus,
  summary: Schema.String,
  detail: Schema.String,
  version: Schema.NullOr(Schema.String),
  fixActions: Schema.Array(DoctorFixAction),
});
export type DoctorCheckResult = typeof DoctorCheckResult.Type;

export const DoctorReport = Schema.Struct({
  checkedAt: IsoDateTime,
  platform: Schema.String,
  arch: Schema.String,
  summary: Schema.Struct({
    ok: Schema.Number,
    warning: Schema.Number,
    error: Schema.Number,
    skipped: Schema.Number,
  }),
  checks: Schema.Array(DoctorCheckResult),
});
export type DoctorReport = typeof DoctorReport.Type;
export const DoctorRunInput = Schema.Struct({
  categories: Schema.optionalKey(Schema.Array(DoctorCheckCategory)),
});
export type DoctorRunInput = typeof DoctorRunInput.Type;
export const DoctorApplyFixInput = Schema.Struct({
  checkId: TrimmedNonEmptyString,
  fixId: TrimmedNonEmptyString,
});
export type DoctorApplyFixInput = typeof DoctorApplyFixInput.Type;
export class DoctorFixError extends Schema.TaggedError<DoctorFixError>()("DoctorFixError", {
  reason: Schema.Literals(["unsupported", "failed"]),
}) {
  override get message() {
    return this.reason === "unsupported"
      ? "This fix is not available."
      : "Could not apply the fix. Run diagnostics again.";
  }
}
