import * as Schema from "effect/Schema";

import type { ProjectId } from "./baseSchemas.ts";

/**
 * Classifies how a thread relates to code:
 * - `general`: non-coding work (company ops, planning, writing, research, personal)
 * - `coding`: engineering work inside a repository / codebase
 * - `hybrid`: company or non-git project work that also has a codebase attached
 */
export const ThreadWorkKind = Schema.Literals(["general", "coding", "hybrid"]);
export type ThreadWorkKind = typeof ThreadWorkKind.Type;

export function resolveThreadWorkKind(input: {
  readonly attachedCodebaseProjectId?: ProjectId | null | undefined;
  readonly isScratch?: boolean | undefined;
  readonly isCompany?: boolean | undefined;
  readonly isGitRepo?: boolean | undefined;
  readonly tracksGitRepositories?: boolean | undefined;
  readonly worktreePath?: string | null | undefined;
}): ThreadWorkKind {
  if (input.attachedCodebaseProjectId != null) return "hybrid";
  if (input.isScratch === true) return "general";
  const hasCodeWorkspace =
    input.isGitRepo === true || input.tracksGitRepositories === true || input.worktreePath != null;
  if (!hasCodeWorkspace) return "general";
  if (input.isCompany === true) return "hybrid";
  return "coding";
}
