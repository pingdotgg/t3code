import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

export const InstructionFileScope = Schema.Literals(["global", "project"]);
export type InstructionFileScope = typeof InstructionFileScope.Type;

export const InstructionFileCategory = Schema.Literals(["rule", "skill"]);
export type InstructionFileCategory = typeof InstructionFileCategory.Type;

export const InstructionFileAgent = Schema.Literals([
  "claude",
  "codex",
  "agents",
  "gemini",
  "cursor",
  "copilot",
  "windsurf",
  "cline",
  "opencode",
]);
export type InstructionFileAgent = typeof InstructionFileAgent.Type;

export const InstructionFileEntry = Schema.Struct({
  id: Schema.String,
  scope: InstructionFileScope,
  category: InstructionFileCategory,
  agent: InstructionFileAgent,
  name: Schema.String,
  displayPath: Schema.String,
  exists: Schema.Boolean,
  /** Core slots shown even before the file exists so the user can see and create them. */
  pinned: Schema.Boolean,
  sizeBytes: Schema.NullOr(Schema.Number),
  updatedAt: Schema.NullOr(Schema.String),
});
export type InstructionFileEntry = typeof InstructionFileEntry.Type;

export const InstructionFilesListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
});
export type InstructionFilesListInput = typeof InstructionFilesListInput.Type;

export const InstructionFilesListResult = Schema.Struct({
  workspaceRoot: Schema.NullOr(Schema.String),
  isWorktree: Schema.Boolean,
  files: Schema.Array(InstructionFileEntry),
});
export type InstructionFilesListResult = typeof InstructionFilesListResult.Type;

export const InstructionFileReadInput = Schema.Struct({
  id: Schema.String,
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
});
export type InstructionFileReadInput = typeof InstructionFileReadInput.Type;

export const InstructionFileReadResult = Schema.Struct({
  id: Schema.String,
  exists: Schema.Boolean,
  contents: Schema.String,
  byteLength: Schema.Number,
  truncated: Schema.Boolean,
  updatedAt: Schema.NullOr(Schema.String),
});
export type InstructionFileReadResult = typeof InstructionFileReadResult.Type;

export const InstructionFileWriteInput = Schema.Struct({
  id: Schema.String,
  contents: Schema.String,
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
});
export type InstructionFileWriteInput = typeof InstructionFileWriteInput.Type;

export const InstructionFileWriteResult = Schema.Struct({
  id: Schema.String,
  byteLength: Schema.Number,
  updatedAt: Schema.NullOr(Schema.String),
});
export type InstructionFileWriteResult = typeof InstructionFileWriteResult.Type;
