import * as Schema from "effect/Schema";
import { EnvironmentId, IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PROJECT_INSTRUCTIONS_MAX_CHARS = 16_000;
export const PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS = 6_000;

export const ProjectContextInstructions = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectContextInstructions = typeof ProjectContextInstructions.Type;

export const ProjectContextGetInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectContextGetInput = typeof ProjectContextGetInput.Type;

export const ProjectContextSnapshot = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String,
  instructionsUpdatedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectContextSnapshot = typeof ProjectContextSnapshot.Type;

export const ProjectContextSetInstructionsInput = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String.check(Schema.isMaxLength(PROJECT_INSTRUCTIONS_MAX_CHARS)),
});
export type ProjectContextSetInstructionsInput = typeof ProjectContextSetInstructionsInput.Type;

export class ProjectContextError extends Schema.TaggedError<ProjectContextError>()(
  "ProjectContextError",
  {
    operation: TrimmedNonEmptyString,
    projectId: Schema.optional(ProjectId),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectContextPromptHome {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export function formatProjectInstructionsForPrompt(
  instructions: string,
  maxChars: number = PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS,
): string {
  const trimmed = instructions.trim();
  if (trimmed.length === 0) return "";
  const body =
    trimmed.length <= maxChars
      ? trimmed
      : `${trimmed.slice(0, Math.max(0, maxChars)).trimEnd()}\n...(truncated to fit context budget)`;
  return `<project_instructions>\n${body}\n</project_instructions>`;
}

export function formatProjectContextForPrompt(input: {
  readonly instructions: string;
  readonly maxInstructionChars?: number | undefined;
  readonly remoteHome?: ProjectContextPromptHome | undefined;
}): string {
  const sections: Array<string> = [];
  const instructionsBlock = formatProjectInstructionsForPrompt(
    input.instructions,
    input.maxInstructionChars,
  );
  if (instructionsBlock.length > 0) {
    sections.push(instructionsBlock);
  }
  if (sections.length === 0) return "";
  const homeLine =
    input.remoteHome === undefined
      ? ""
      : `\nProject context home: environmentId="${input.remoteHome.environmentId}", projectId="${input.remoteHome.projectId}".`;
  return `<project_context>\n${sections.join("\n\n")}${homeLine}\n</project_context>`;
}
