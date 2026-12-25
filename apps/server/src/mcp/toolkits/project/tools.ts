import { McpAttachmentInput } from "../attachment/input.ts";
import {
  GitRefName,
  NonBlankString,
  NonNegativeInt,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2DelegatedFrom,
  OriginatingProject,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  clampedPositiveInt,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadImportResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_TRACKED_FOLDERS_MAX,
  Project,
  ProjectCreatePayload,
  ProjectMemoryFile,
  ProjectMemoryRead,
  ProjectMemoryWrite,
  ProjectWorkersQuery,
  ProjectWorkerPage,
  ProjectUpdatePayload,
} from "@t3tools/contracts/project";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { RuntimeMode, ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "@t3tools/contracts/sourceControl";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
/**
 * A listed project. Clients outside a thread get every `Project` field. An agent's rows only
 * identify the project; `t3_project_read` returns the rest.
 */
const ProjectListRow = Schema.Struct({
  ...Project.fields,
  repositoryIdentity: Schema.optional(
    Schema.NullOr(RepositoryIdentity.mapFields(Struct.mapPick(["locator"], Schema.optional))),
  ),
  ...Struct.map(
    Struct.pick(Project.fields, [
      "defaultModelSelection",
      "scripts",
      "createdAt",
      "updatedAt",
      "deletedAt",
    ]),
    Schema.optional,
  ),
});
export type ProjectListRow = typeof ProjectListRow.Type;
const ProjectListTool = Tool.make("t3_project_list", {
  ...shared,
  description: "List projects. Pages shift.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(ProjectListRow),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("t3_project_read", {
  ...shared,
  description: "Workspace and scripts.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectMemoryReadTool = Tool.make("t3_project_memory_read", {
  ...shared,
  dependencies: [...shared.dependencies, ServerConfig.ServerConfig],
  description: "MEMORY.md, INSTRUCTIONS.md or topic, revision and topic list.",
  parameters: Schema.Struct({ name: ProjectMemoryRead.fields.name }),
  success: ProjectMemoryFile,
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectMemoryWriteTool = Tool.make("t3_project_memory_write", {
  ...shared,
  dependencies: [...shared.dependencies, ServerConfig.ServerConfig],
  description:
    "Save MEMORY.md (200 lines, 16 KiB) or topic.md. Use read revision, null to create. No secrets.",
  parameters: Schema.Struct({
    name: ProjectMemoryWrite.fields.name,
    revision: ProjectMemoryWrite.fields.revision,
    content: ProjectMemoryWrite.fields.content,
  }),
  success: ProjectMemoryFile,
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, true);
const ProjectWorkersTool = Tool.make("t3_project_workers", {
  ...shared,
  description: "Workers, decisions and results.",
  parameters: ProjectWorkersQuery,
  success: ProjectWorkerPage,
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("t3_project_create", {
  ...shared,
  description:
    "Register folder. Omit workspaceRoot for a new git repo with initial commit (check commitError). Clone via t3_project_clone.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProjectCreatePayload.fields,
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [...shared.dependencies, ManagedProjectFolders.ManagedProjectFolders],
}).annotate(Tool.Destructive, true);
const ProjectUpdateTool = Tool.make("t3_project_update", {
  ...shared,
  description: "Patch settings. coordinator=null clears. worker links/unlinks a thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
    coordinator: ProjectUpdatePayload.fields.coordinator.annotateKey({ advertiseNull: true }),
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
}).annotate(Tool.Destructive, true);
const ProjectDeleteTool = Tool.make("t3_project_delete", {
  ...shared,
  description: "Keep files. Nonempty projects need force=true.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    force: Schema.optionalKey(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
  ],
}).annotate(Tool.Destructive, true);
const ProjectCloneTool = Tool.make("t3_project_clone", {
  ...shared,
  description: "Clone into new/empty path, then t3_project_create there.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...SourceControlCloneRepositoryInput.fields,
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
const ThreadLaunchWorkspaceStrategy = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("root"),
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: TrimmedNonEmptyString,
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: Schema.optional(GitRefName),
    branch: Schema.optional(GitRefName),
    startFromOrigin: Schema.optional(Schema.Boolean),
    repositories: Schema.optional(
      Schema.Array(Schema.Struct({ path: NonBlankString }))
        .check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX))
        .annotate({
          description: "Tracked folders. Default all, none above 8.",
        }),
    ),
  }),
]);
const ThreadLaunchTool = Tool.make("t3_thread_launch", {
  ...shared,
  description:
    "Start top-level thread. Inherits project, model and mode ceiling. Outside threads pass projectId or scratch. Reuse clientRequestId on retry. Follow via t3_thread_read/wait. Cite link.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description: "New folder. Excludes projectId/workspaceStrategy.",
      }),
    ),
    reviewPullRequest: Schema.optional(
      Schema.String.annotate({
        description: "PR URL. Settles on merge.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      ThreadLaunchWorkspaceStrategy.annotate({
        description:
          "Default root: project checkout. existing_worktree needs worktreePath. worktree copies no edits, uses baseRef or remote/branch (local without remote). Stacked/unpublished: local base, startFromOrigin false.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "Omit message and attachments for idle.",
      }),
    ),
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As t3_thread_send. Needs message.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    notifyOnCompletion: Schema.optional(
      Schema.Boolean.annotate({
        description: "Best-effort wake to act on first result.",
      }),
    ),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optionalKey(
      Schema.Struct({
        ...OrchestrationV2DelegatedFrom.fields,
        // The prefix stays in message for older peers. Do not send the snapshot twice.
        origin: Schema.optional(
          Schema.Struct({
            environmentId: OriginatingProject.fields.environmentId,
            projectId: OriginatingProject.fields.projectId,
            length: NonNegativeInt.check(Schema.isBetween({ minimum: 1, maximum: 120000 })),
          }),
        ).annotateKey({ peerOnly: true }),
      }),
    ),
    /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadImportTool = Tool.make("t3_thread_import", {
  ...shared,
  description:
    "Create a thread here that continues a conversation handed off from another T3 Code environment. `messages` become its history; `continuationPrompt` starts its first run. A retry with the same `source` returns the same thread.",
  parameters: OrchestratorMcpThreadImportInput,
  success: OrchestratorMcpThreadImportResult,
  dependencies: [
    ...shared.dependencies,
    ThreadImportService.ThreadImportService,
    ProviderRegistry.ProviderRegistry,
    HandoffImport.HandoffImport,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  // A linked environment's handoff calls this; nothing else is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ThreadImportTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectMemoryReadTool,
  ProjectMemoryWriteTool,
  ProjectWorkersTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
);
