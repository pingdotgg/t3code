// Inspired by stablyai/orca (MIT) https://github.com/stablyai/orca
import * as Schema from "effect/Schema";
import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ExternalCliProvider = Schema.Literals(["claude", "codex", "opencode"]);
export type ExternalCliProvider = typeof ExternalCliProvider.Type;
const sessionId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export const ExternalCliSessionSummary = Schema.Struct({
  id: Schema.String,
  provider: ExternalCliProvider,
  sessionId,
  title: Schema.String,
  cwd: Schema.String,
  projectName: Schema.String,
  messageCount: Schema.Int,
  updatedAt: Schema.String,
  sizeBytes: Schema.Number,
  previewText: Schema.String,
  truncated: Schema.optionalKey(Schema.Boolean),
  model: Schema.NullOr(Schema.String),
  alreadyImportedThreadId: Schema.NullOr(ThreadId),
});
export type ExternalCliSessionSummary = typeof ExternalCliSessionSummary.Type;
export const SessionImportListInput = Schema.Struct({
  provider: Schema.optionalKey(ExternalCliProvider),
  projectId: Schema.optionalKey(ProjectId),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export const SessionImportListResult = Schema.Struct({
  sessions: Schema.Array(ExternalCliSessionSummary),
  projects: Schema.Array(
    Schema.Struct({ id: ProjectId, title: Schema.String, workspaceRoot: Schema.String }),
  ),
});
export const SessionImportInput = Schema.Struct({
  provider: ExternalCliProvider,
  sessionId,
  projectId: Schema.optionalKey(ProjectId),
  resumeNativeSession: Schema.optionalKey(Schema.Boolean),
});
export const SessionImportResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  created: Schema.Boolean,
});
export class SessionImportError extends Schema.TaggedError<SessionImportError>()(
  "SessionImportError",
  { message: Schema.String },
) {}
