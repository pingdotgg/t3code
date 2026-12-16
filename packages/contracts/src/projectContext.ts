import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const PROJECT_INSTRUCTIONS_MAX_CHARS = 16_000;
export const PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS = 6_000;

export const PROJECT_MEMORY_TITLE_MAX_CHARS = 160;
export const PROJECT_MEMORY_CONTENT_MAX_CHARS = 2_000;
export const PROJECT_MEMORY_INJECT_MAX_CHARS = 4_000;
export const PROJECT_MEMORY_INJECT_MAX_ENTRIES = 20;

export const PROJECT_LIBRARY_TITLE_MAX_CHARS = 200;
export const PROJECT_LIBRARY_SUMMARY_MAX_CHARS = 1_000;
export const PROJECT_LIBRARY_PATH_MAX_CHARS = 4_096;
export const PROJECT_LIBRARY_URL_MAX_CHARS = 2_048;

export const ProjectMemoryId = TrimmedNonEmptyString.pipe(Schema.brand("ProjectMemoryId"));
export type ProjectMemoryId = typeof ProjectMemoryId.Type;

export const ProjectMemoryCategory = Schema.Literals(["decision", "convention", "context"]);
export type ProjectMemoryCategory = typeof ProjectMemoryCategory.Type;

export const ProjectMemoryStatus = Schema.Literals(["active", "archived"]);
export type ProjectMemoryStatus = typeof ProjectMemoryStatus.Type;

export const ProjectMemorySourceKind = Schema.Literals(["user", "coordinator", "subagent", "mcp"]);
export type ProjectMemorySourceKind = typeof ProjectMemorySourceKind.Type;

export const ProjectMemorySource = Schema.Struct({
  kind: ProjectMemorySourceKind,
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  threadId: Schema.optionalKey(ThreadId),
  environmentId: Schema.optionalKey(EnvironmentId),
});
export type ProjectMemorySource = typeof ProjectMemorySource.Type;

export const ProjectMemoryEntry = Schema.Struct({
  id: ProjectMemoryId,
  projectId: ProjectId,
  category: ProjectMemoryCategory,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
  content: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
  status: ProjectMemoryStatus,
  revision: PositiveInt,
  source: ProjectMemorySource,
  updatedBy: ProjectMemorySource,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectMemoryEntry = typeof ProjectMemoryEntry.Type;

export const ProjectLibraryItemId = TrimmedNonEmptyString.pipe(
  Schema.brand("ProjectLibraryItemId"),
);
export type ProjectLibraryItemId = typeof ProjectLibraryItemId.Type;

export const ProjectLibraryItemKind = Schema.Literals([
  "reference",
  "file",
  "report",
  "plan",
  "link",
]);
export type ProjectLibraryItemKind = typeof ProjectLibraryItemKind.Type;

export const ProjectLibraryItemOrigin = Schema.Literals(["user_pinned", "agent_registered"]);
export type ProjectLibraryItemOrigin = typeof ProjectLibraryItemOrigin.Type;

export const ProjectLibraryItem = Schema.Struct({
  id: ProjectLibraryItemId,
  projectId: ProjectId,
  kind: ProjectLibraryItemKind,
  origin: ProjectLibraryItemOrigin,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_LIBRARY_TITLE_MAX_CHARS)),
  summary: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_SUMMARY_MAX_CHARS)),
  ),
  filePath: Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_PATH_MAX_CHARS))),
  url: Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_URL_MAX_CHARS))),
  environmentId: Schema.NullOr(EnvironmentId),
  threadId: Schema.NullOr(ThreadId),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectLibraryItem = typeof ProjectLibraryItem.Type;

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
  memories: Schema.Array(ProjectMemoryEntry),
  libraryItems: Schema.Array(ProjectLibraryItem),
});
export type ProjectContextSnapshot = typeof ProjectContextSnapshot.Type;

export const ProjectContextSetInstructionsInput = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String.check(Schema.isMaxLength(PROJECT_INSTRUCTIONS_MAX_CHARS)),
});
export type ProjectContextSetInstructionsInput = typeof ProjectContextSetInstructionsInput.Type;

export const ProjectContextUpsertMemoryInput = Schema.Struct({
  projectId: ProjectId,
  memoryId: Schema.optionalKey(ProjectMemoryId),
  category: ProjectMemoryCategory,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
  content: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
});
export type ProjectContextUpsertMemoryInput = typeof ProjectContextUpsertMemoryInput.Type;

export const ProjectContextSetMemoryStatusInput = Schema.Struct({
  projectId: ProjectId,
  memoryId: ProjectMemoryId,
  status: ProjectMemoryStatus,
});
export type ProjectContextSetMemoryStatusInput = typeof ProjectContextSetMemoryStatusInput.Type;

export const ProjectContextAddLibraryItemInput = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectLibraryItemKind,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_LIBRARY_TITLE_MAX_CHARS)),
  summary: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_SUMMARY_MAX_CHARS))),
  ),
  filePath: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_PATH_MAX_CHARS))),
  ),
  url: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_URL_MAX_CHARS))),
  ),
  environmentId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
});
export type ProjectContextAddLibraryItemInput = typeof ProjectContextAddLibraryItemInput.Type;

export const ProjectContextSetLibraryItemArchivedInput = Schema.Struct({
  projectId: ProjectId,
  itemId: ProjectLibraryItemId,
  archived: Schema.Boolean,
});
export type ProjectContextSetLibraryItemArchivedInput =
  typeof ProjectContextSetLibraryItemArchivedInput.Type;

export const ProjectContextRemoveLibraryItemInput = Schema.Struct({
  projectId: ProjectId,
  itemId: ProjectLibraryItemId,
});
export type ProjectContextRemoveLibraryItemInput = typeof ProjectContextRemoveLibraryItemInput.Type;

export const ProjectContextRemoveLibraryItemResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type ProjectContextRemoveLibraryItemResult =
  typeof ProjectContextRemoveLibraryItemResult.Type;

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

export interface FormattedProjectMemories {
  readonly text: string;
  readonly includedCount: number;
  readonly omittedCount: number;
  readonly totalActiveCount: number;
  readonly charCount: number;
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

export function formatProjectMemoriesForPrompt(
  memories: ReadonlyArray<ProjectMemoryEntry>,
  options?: {
    readonly maxChars?: number | undefined;
    readonly maxEntries?: number | undefined;
  },
): FormattedProjectMemories {
  const maxChars = options?.maxChars ?? PROJECT_MEMORY_INJECT_MAX_CHARS;
  const maxEntries = options?.maxEntries ?? PROJECT_MEMORY_INJECT_MAX_ENTRIES;
  const active = memories
    .filter((entry) => entry.status === "active")
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  if (active.length === 0) {
    return { text: "", includedCount: 0, omittedCount: 0, totalActiveCount: 0, charCount: 0 };
  }

  // Pick the freshest memories that fit the budget, then render them in append-only
  // createdAt ASC order so adding new memories appends to the tail without mutating the prefix.
  const selected: Array<{ readonly entry: ProjectMemoryEntry; readonly line: string }> = [];
  let charCount = 0;
  for (const entry of active) {
    if (selected.length >= maxEntries) break;
    const dateStamp = entry.updatedAt.slice(0, 10);
    const singleLineContent = entry.content.replace(/\s+/g, " ").trim();
    const prefix = `- [${entry.category}] ${entry.title} (id=${entry.id}, source=${entry.updatedBy.kind}, updated=${dateStamp}): `;
    const candidate = `${prefix}${singleLineContent}`;
    const separatorLen = selected.length === 0 ? 0 : 1;
    if (charCount + separatorLen + candidate.length <= maxChars) {
      selected.push({ entry, line: candidate });
      charCount += separatorLen + candidate.length;
      continue;
    }
    if (selected.length === 0) {
      const available = Math.max(0, maxChars - prefix.length - 1);
      const clipped =
        available > 0
          ? `${prefix}${singleLineContent.slice(0, available).trimEnd()}…`
          : prefix.trimEnd();
      selected.push({ entry, line: clipped });
      charCount = clipped.length;
    }
    break;
  }

  selected.sort(
    (left, right) =>
      left.entry.createdAt.localeCompare(right.entry.createdAt) ||
      left.entry.id.localeCompare(right.entry.id),
  );
  const lines = selected.map((item) => item.line);

  const omittedCount = active.length - lines.length;
  const omissionNote =
    omittedCount > 0
      ? `\n(+${omittedCount} older project memories omitted; call t3_project_memory_list to read all.)`
      : "";
  const body = `${lines.join("\n")}${omissionNote}`;
  return {
    text: `<project_memory>\n${body}\n</project_memory>`,
    includedCount: lines.length,
    omittedCount,
    totalActiveCount: active.length,
    charCount,
  };
}

export function formatProjectContextForPrompt(input: {
  readonly instructions: string;
  readonly instructionsCleared?: boolean | undefined;
  readonly memories?: ReadonlyArray<ProjectMemoryEntry> | undefined;
  readonly memoriesCleared?: boolean | undefined;
  readonly maxInstructionChars?: number | undefined;
  readonly maxMemoryChars?: number | undefined;
  readonly maxMemoryEntries?: number | undefined;
  readonly remoteHome?: ProjectContextPromptHome | undefined;
}): string {
  const sections: Array<string> = [];
  const instructionsBlock = formatProjectInstructionsForPrompt(
    input.instructions,
    input.maxInstructionChars,
  );
  if (instructionsBlock.length > 0) {
    sections.push(instructionsBlock);
  } else if (input.instructionsCleared === true) {
    sections.push(
      "<project_instructions>\nProject instructions were cleared. Disregard any previously delivered <project_instructions> from earlier in this session.\n</project_instructions>",
    );
  }
  const memoriesBlock =
    input.memories === undefined
      ? ""
      : formatProjectMemoriesForPrompt(input.memories, {
          maxChars: input.maxMemoryChars,
          maxEntries: input.maxMemoryEntries,
        }).text;
  if (memoriesBlock.length > 0) {
    sections.push(memoriesBlock);
  } else if (input.memoriesCleared === true) {
    sections.push(
      "<project_memory>\nAll active project memories were archived or cleared. Disregard any previously delivered <project_memory> entries from earlier in this session.\n</project_memory>",
    );
  }
  if (sections.length === 0) return "";
  const homeLine =
    input.remoteHome === undefined
      ? ""
      : `\nProject context home: environmentId="${input.remoteHome.environmentId}", projectId="${input.remoteHome.projectId}".`;
  return `<project_context>\n${sections.join("\n\n")}${homeLine}\n</project_context>`;
}
