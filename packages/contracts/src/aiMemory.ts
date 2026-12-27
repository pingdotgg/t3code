import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";

export const AI_MEMORY_MAX_BYTES = 512 * 1024;
const id = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const AiMemoryEntry = Schema.Struct({
  id,
  source: Schema.Literals(["claude", "codex", "antigravity", "project"]),
  scope: Schema.Literals(["global", "project"]),
  title: Schema.String,
  filePath: Schema.String,
  projectPath: Schema.NullOr(Schema.String),
  sizeBytes: Schema.Int,
  updatedAt: Schema.String,
  editable: Schema.Boolean,
  preview: Schema.String,
});
export type AiMemoryEntry = typeof AiMemoryEntry.Type;
export const AiMemoryListInput = Schema.Struct({ projectId: Schema.optionalKey(ProjectId) });
export const AiMemoryListResult = Schema.Struct({ entries: Schema.Array(AiMemoryEntry) });
export const AiMemoryReadInput = Schema.Struct({ id });
const content = Schema.String.check(Schema.isMaxLength(AI_MEMORY_MAX_BYTES));
export const AiMemoryDocument = Schema.Struct({
  entry: AiMemoryEntry,
  content,
  mtimeMs: Schema.Number,
});
export type AiMemoryDocument = typeof AiMemoryDocument.Type;
export const AiMemoryDeleteInput = Schema.Struct({ id, expectedMtimeMs: Schema.Finite });
export const AiMemoryWriteInput = Schema.Struct({ ...AiMemoryDeleteInput.fields, content });
export const AiMemoryDeleteResult = Schema.Struct({ id });
export class AiMemoryError extends Schema.TaggedError<AiMemoryError>()("AiMemoryError", {
  message: Schema.String,
}) {}
