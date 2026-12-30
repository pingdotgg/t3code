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
  ProjectUpdatePayload,
} from "@t3tools/contracts/project";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { RuntimeMode, ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlProviderKind,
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
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { describedField } from "../../advertisedJsonSchema.ts";

const ProjectIdField = describedField(ProjectId, "Project id, from `t3_project_list`.");
const ModelSelectionField = Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)).annotate({
  description: "Model its new threads start with; values from `orchestrator_capabilities`.",
});
const ScriptsField = ProjectCreatePayload.fields.scripts.annotate({
  description: "Saved commands, shaped as `t3_project_read` returns them. Replaces the list.",
});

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
  description:
    "List this environment's projects with their ids, folders and scripts. Start here to find a `projectId`. Pages can shift while projects change.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    cursor: Schema.optional(
      describedField(NonNegativeInt, "Where to resume: the last page's `nextCursor`."),
    ),
    limit: Schema.optional(
      describedField(clampedPositiveInt(100), "Projects per page, up to 100."),
    ),
  }),
  success: Schema.Struct({
    projects: Schema.Array(ProjectListRow),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Title, "List projects")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);
const ProjectReadTool = Tool.make("t3_project_read", {
  ...shared,
  description:
    "Read one project: its folder, default model and saved scripts. Use `t3_project_list` to find the id.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectIdField,
  }),
})
  .annotate(Tool.Title, "Read a project")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);
const ProjectCreateTool = Tool.make("t3_project_create", {
  ...shared,
  description:
    "Register a project folder. `createWorkspaceRootIfMissing` creates it; a registered folder is rejected. No `workspaceRoot`: makes a git repo from `title` with README, icon, first commit (`commitError` on failure; project still exists). Clone first with `t3_project_clone` if needed.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    title: describedField(ProjectCreatePayload.fields.title, "Name shown in T3 Code."),
    workspaceRoot: Schema.optional(
      describedField(
        TrimmedNonEmptyString,
        "Absolute path of the folder. Omit for a new repo named after `title`.",
      ),
    ),
    createWorkspaceRootIfMissing: Schema.optional(
      Schema.Boolean.annotate({ description: "Create `workspaceRoot` when it does not exist." }),
    ),
    defaultModelSelection: ModelSelectionField,
    scripts: ScriptsField,
    trackedFolders: ProjectUpdatePayload.fields.trackedFolders,
    clientRequestId: Schema.optional(
      describedField(
        OrchestratorMcpClientRequestId,
        "On error or lost reply, retry with the same value to get the same project.",
      ),
    ),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [
    ...shared.dependencies,
    ManagedProjectFolders.ManagedProjectFolders,
    Digest.Digest,
  ],
})
  .annotate(Tool.Title, "Create a project")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, false);
const ProjectUpdateTool = Tool.make("t3_project_update", {
  ...shared,
  description:
    "Update one project's settings. Omitted fields are unchanged; a list you pass replaces the whole list. Returns the project after the change.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectIdField,
    ...ProjectUpdatePayload.fields,
    title: Schema.optional(describedField(TrimmedNonEmptyString, "New name.")),
    workspaceRoot: Schema.optional(
      describedField(TrimmedNonEmptyString, "New absolute folder path."),
    ),
    defaultModelSelection: ModelSelectionField,
    autoPull: Schema.optional(
      Schema.Boolean.annotate({ description: "Pull its default branch when T3 Code starts." }),
    ),
    projectIcon: ProjectUpdatePayload.fields.projectIcon
      .annotate({ description: "Sidebar icon. null restores the default." })
      .annotateKey({ advertiseNull: true }),
    faviconPath: ProjectUpdatePayload.fields.faviconPath
      .annotate({ description: "Icon image path inside the project. null clears it." })
      .annotateKey({ advertiseNull: true }),
    defaultThreadEnvMode: ProjectUpdatePayload.fields.defaultThreadEnvMode
      .annotate({ description: "Where its new threads run. null follows the environment." })
      .annotateKey({ advertiseNull: true }),
    scripts: ScriptsField,
    pinned: Schema.optional(Schema.Boolean.annotate({ description: "Pin it in the sidebar." })),
    expectedRevision: Schema.optional(
      Schema.String.annotate({
        description: "Its `updatedAt` from your read. If it changed since, nothing is saved.",
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Update a project")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);
const ProjectDeleteTool = Tool.make("t3_project_delete", {
  ...shared,
  description:
    "Delete one project from T3 Code. Nonempty needs `force: true`. Folder on disk stays. To hide it but keep it, use `t3_project_update` with `archived: true`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectIdField,
    force: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Delete it even when it is not empty." }),
    ),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
  ],
})
  .annotate(Tool.Title, "Delete a project")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, false);
const ProjectCloneTool = Tool.make("t3_project_clone", {
  ...shared,
  description:
    "Clone a repository (`destinationPath` new or empty). Register after with `t3_project_create`, with the same `environmentId`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    provider: Schema.optional(
      describedField(SourceControlProviderKind, "Host kind, e.g. `github`. With `repository`."),
    ),
    repository: Schema.optional(
      describedField(TrimmedNonEmptyString, "`owner/name` on `provider`. Or give `remoteUrl`."),
    ),
    remoteUrl: Schema.optional(describedField(TrimmedNonEmptyString, "Git URL to clone.")),
    destinationPath: describedField(
      TrimmedNonEmptyString,
      "Absolute path to clone into; new or empty.",
    ),
    protocol: SourceControlCloneRepositoryInput.fields.protocol.annotate({
      description: "Clone over ssh or https; `auto` picks one.",
    }),
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Title, "Clone a repository")
  .annotate(Tool.Strict, true)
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
          description: "Tracked Git folders to give a worktree. Default: all, or none above 8.",
        }),
    ),
  }),
]);
const ThreadLaunchTool = Tool.make("t3_thread_launch", {
  ...shared,
  description:
    "Top-level thread. Task in `message`. Inherits project, model, modes (cannot exceed yours). Outside a thread: `projectId` or `scratch`. Reuse `clientRequestId` to retry or check via `t3_thread_list`. Follow: `t3_thread_read`/`t3_thread_wait`. Cite `link`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
      }),
    ),
    reviewPullRequest: Schema.optional(
      Schema.String.annotate({
        description: "Dedicated review thread's PR URL; it settles on merge.",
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
          "worktree: from baseRef. Honor a requested base; else independent work: remote/branch (e.g. origin/main), startFromOrigin true; no remote: local default. Stacked/unpublished: local base, startFromOrigin false. existing_worktree: bind worktreePath. root (default): project checkout, not yours. Uncommitted edits not copied.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    attachments: Schema.optional(
      Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8)).annotate({
        description: "Fresh t3_attachment_prepare_upload ids, not sent ones.",
      }),
    ),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `t3_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    notifyOnCompletion: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Wake you once when its first run ends, only to act on its result. Best effort.",
      }),
    ),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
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
    next: Schema.optional(Schema.String),
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    LaunchNotices.LaunchNotices,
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
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
);
