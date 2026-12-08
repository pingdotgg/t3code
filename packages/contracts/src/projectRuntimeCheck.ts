import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";
import { ProjectRuntimeId } from "./projectRuntimes.ts";
import { RuntimePathProblem } from "./projectRuntimeState.ts";

export const ProjectRuntimeCheckInput = Schema.Struct({
  runtimeId: ProjectRuntimeId,
  projectId: ProjectId,
  checkPaths: Schema.Boolean,
});
export type ProjectRuntimeCheckInput = typeof ProjectRuntimeCheckInput.Type;

export const ProjectRuntimeCheckStatus = Schema.Union([
  Schema.TaggedStruct("Running", {}),
  Schema.TaggedStruct("Stopped", {}),
  Schema.TaggedStruct("Failed", {
    detail: Schema.String,
    exitCode: Schema.optionalKey(Schema.Number),
  }),
  Schema.TaggedStruct("NotConfigured", {}),
]);
export type ProjectRuntimeCheckStatus = typeof ProjectRuntimeCheckStatus.Type;

export const ProjectRuntimePathCheck = Schema.Union([
  Schema.TaggedStruct("Checked", {
    ok: Schema.Boolean,
    problems: Schema.Array(RuntimePathProblem),
    checkedCount: Schema.Number,
    warning: Schema.optionalKey(Schema.Struct({ expected: Schema.String, actual: Schema.String })),
  }),
  Schema.TaggedStruct("SkippedNotRunning", {}),
  Schema.TaggedStruct("SkippedStatusFailed", {}),
]);
export type ProjectRuntimePathCheck = typeof ProjectRuntimePathCheck.Type;

export const ProjectRuntimeCheckResult = Schema.Struct({
  status: ProjectRuntimeCheckStatus,
  pathCheck: Schema.optionalKey(ProjectRuntimePathCheck),
});
export type ProjectRuntimeCheckResult = typeof ProjectRuntimeCheckResult.Type;

export const ProjectRuntimeDetectInput = Schema.Struct({ projectId: ProjectId });
export type ProjectRuntimeDetectInput = typeof ProjectRuntimeDetectInput.Type;

export const ProjectRuntimeDetectResult = Schema.Union([
  Schema.TaggedStruct("Matched", { runtimeId: ProjectRuntimeId, detectPath: Schema.String }),
  Schema.TaggedStruct("NoMatch", {}),
  Schema.TaggedStruct("ProjectNotFound", {}),
]);
export type ProjectRuntimeDetectResult = typeof ProjectRuntimeDetectResult.Type;
