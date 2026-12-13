import {
  EnvironmentId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PROJECT_LIBRARY_PATH_MAX_CHARS,
  PROJECT_LIBRARY_SUMMARY_MAX_CHARS,
  PROJECT_LIBRARY_TITLE_MAX_CHARS,
  PROJECT_LIBRARY_URL_MAX_CHARS,
  PROJECT_MEMORY_CONTENT_MAX_CHARS,
  PROJECT_MEMORY_TITLE_MAX_CHARS,
  ProjectId,
  ProjectLibraryItem,
  ProjectLibraryItemKind,
  ProjectMemoryCategory,
  ProjectMemoryEntry,
  ProjectMemoryId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectContextService from "../../../project/ProjectContextService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const sharedDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectContextService.ProjectContextService,
];

const ProjectMemoryListTool = Tool.make("t3_project_memory_list", {
  description:
    "List shared project memories (decisions, conventions, context). Defaults to the caller's project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    category: Schema.optional(ProjectMemoryCategory),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    memories: Schema.Array(ProjectMemoryEntry),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectMemoryUpsertTool = Tool.make("t3_project_memory_upsert", {
  description:
    "Append a shared project memory (omit memoryId) or update an existing entry (pass memoryId). Records source and timestamp; never deletes entries.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    memoryId: Schema.optional(ProjectMemoryId),
    category: ProjectMemoryCategory,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
    content: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
  }),
  success: ProjectMemoryEntry,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
}).annotate(Tool.Destructive, false);

const ProjectLibraryListTool = Tool.make("t3_project_library_list", {
  description:
    "List pinned references and registered deliverables in a project's Library. Defaults to the caller's project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    kind: Schema.optional(ProjectLibraryItemKind),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    items: Schema.Array(ProjectLibraryItem),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectLibraryRegisterTool = Tool.make("t3_project_library_register", {
  description:
    "Register a deliverable or reference (report, plan, file, link) in the project Library. Records artifactEnvironmentId and threadId so users can open it across linked environments.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    kind: ProjectLibraryItemKind,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_LIBRARY_TITLE_MAX_CHARS)),
    summary: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_SUMMARY_MAX_CHARS)),
    ),
    filePath: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_PATH_MAX_CHARS)),
    ),
    url: Schema.optional(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_URL_MAX_CHARS))),
    artifactEnvironmentId: Schema.optional(EnvironmentId),
    threadId: Schema.optional(ThreadId),
  }),
  success: ProjectLibraryItem,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
}).annotate(Tool.Destructive, false);

export const ProjectContextToolkit = Toolkit.make(
  ProjectMemoryListTool,
  ProjectMemoryUpsertTool,
  ProjectLibraryListTool,
  ProjectLibraryRegisterTool,
);
