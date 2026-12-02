import * as Schema from "effect/Schema";

import { BotId, BotSkillName } from "./bot.ts";
import {
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";

export const SavedProcedureKind = Schema.Literals(["skill", "routine"]);
export type SavedProcedureKind = typeof SavedProcedureKind.Type;

export const SavedProcedureStatus = Schema.Literals(["saved", "undone"]);
export type SavedProcedureStatus = typeof SavedProcedureStatus.Type;

export const SavedProcedureRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  botId: BotId,
  projectId: ProjectId,
  kind: SavedProcedureKind,
  name: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  sourceThreadId: ThreadId,
  sourceRunId: Schema.optionalKey(Schema.String),
  inputs: Schema.Array(TrimmedNonEmptyString),
  criteria: Schema.Array(TrimmedNonEmptyString),
  stepsMarkdown: TrimmedNonEmptyString,
  fixtureSummary: Schema.optionalKey(Schema.String),
  skillName: Schema.optionalKey(BotSkillName),
  scheduledTaskId: Schema.optionalKey(ScheduledTaskId),
  status: SavedProcedureStatus,
  createdAt: IsoDateTime,
  undoneAt: Schema.NullOr(IsoDateTime),
});
export type SavedProcedureRecord = typeof SavedProcedureRecord.Type;

export const BotProcedureListInput = Schema.Struct({
  botId: Schema.optionalKey(BotId),
  includeUndone: Schema.optionalKey(Schema.Boolean),
});
export type BotProcedureListInput = typeof BotProcedureListInput.Type;

export const BotProcedureListResult = Schema.Struct({
  procedures: Schema.Array(SavedProcedureRecord),
});
export type BotProcedureListResult = typeof BotProcedureListResult.Type;

export const BotProcedureSaveInput = Schema.Struct({
  botId: BotId,
  kind: SavedProcedureKind,
  name: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  sourceThreadId: ThreadId,
  sourceRunId: Schema.optionalKey(Schema.String),
  inputs: Schema.Array(Schema.String),
  criteria: Schema.Array(Schema.String),
  stepsMarkdown: TrimmedNonEmptyString,
  fixtureSummary: Schema.optionalKey(Schema.String),
  routineSchedule: Schema.optionalKey(ScheduledTaskUpsertSchedule),
});
export type BotProcedureSaveInput = typeof BotProcedureSaveInput.Type;

export const BotProcedureSaveResult = Schema.Struct({
  procedure: SavedProcedureRecord,
});
export type BotProcedureSaveResult = typeof BotProcedureSaveResult.Type;

export const BotProcedureUndoInput = Schema.Struct({
  procedureId: TrimmedNonEmptyString,
});
export type BotProcedureUndoInput = typeof BotProcedureUndoInput.Type;

export const BotProcedureUndoResult = Schema.Struct({
  procedure: SavedProcedureRecord,
});
export type BotProcedureUndoResult = typeof BotProcedureUndoResult.Type;

export class BotProcedureError extends Schema.TaggedError<BotProcedureError>()(
  "BotProcedureError",
  {
    message: Schema.String,
  },
) {}

interface ProcedureSectionsInput {
  readonly name: string;
  readonly description: string;
  readonly sourceThreadId: string;
  readonly inputs: ReadonlyArray<string>;
  readonly criteria: ReadonlyArray<string>;
  readonly stepsMarkdown: string;
  readonly fixtureSummary?: string | undefined;
}

const yamlScalar = (value: string): string => JSON.stringify(value);

const bulletList = (items: ReadonlyArray<string>, fallback: string): string => {
  const entries = items.map((item) => item.trim()).filter((item) => item.length > 0);
  if (entries.length === 0) return `- ${fallback}`;
  return entries.map((item) => `- ${item}`).join("\n");
};

export function renderProcedureSkillMarkdown(input: ProcedureSectionsInput): string {
  const fixture =
    input.fixtureSummary !== undefined && input.fixtureSummary.trim().length > 0
      ? input.fixtureSummary.trim()
      : "See the source thread for the original successful run.";
  return [
    "---",
    `name: ${yamlScalar(input.name)}`,
    `description: ${yamlScalar(input.description)}`,
    "---",
    "",
    "## Inputs",
    "",
    bulletList(input.inputs, "No structured inputs; read the request in context."),
    "",
    "## Steps",
    "",
    input.stepsMarkdown.trim(),
    "",
    "## Verification criteria",
    "",
    bulletList(input.criteria, "The run output matches the request."),
    "",
    "## Reference fixture",
    "",
    `Saved from a successful run in thread ${input.sourceThreadId}. ${fixture}`,
    "",
  ].join("\n");
}

export function buildProcedureRoutinePrompt(input: ProcedureSectionsInput): string {
  return [
    input.description.trim(),
    "",
    "## Inputs",
    "",
    bulletList(input.inputs, "No structured inputs; read the request in context."),
    "",
    "## Steps",
    "",
    input.stepsMarkdown.trim(),
    "",
    "## Verification criteria",
    "",
    bulletList(input.criteria, "The run output matches the request."),
    "",
  ].join("\n");
}
