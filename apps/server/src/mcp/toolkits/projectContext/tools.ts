import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PROJECT_MEMORY_CONTENT_MAX_CHARS,
  PROJECT_MEMORY_TITLE_MAX_CHARS,
  ProjectId,
  ProjectMemoryCategory,
  ProjectMemoryEntry,
  ProjectMemoryId,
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

export const ProjectContextToolkit = Toolkit.make(ProjectMemoryListTool, ProjectMemoryUpsertTool);
