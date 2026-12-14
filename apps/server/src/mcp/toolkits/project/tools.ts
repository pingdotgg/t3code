import {
  QuotaProfileBinding,
  CanonicalModelSelection,
  ModelSelection,
} from "@t3tools/contracts/modelSelection";
import { LinkedWorkflowSeat } from "@t3tools/contracts/providerWorkflow";
import {
  clampedPositiveInt,
  EnvironmentId,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import {
  DelegatedWorktreeCommit,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2WorkflowOrigin,
  SpawnScopeKey,
  ThreadWork,
} from "@t3tools/contracts/orchestrationV2";
import { RuntimeMode, ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import { ProviderOptionSelection } from "@t3tools/contracts/model";
import { Project, ProjectCreatePayload, ProjectUpdatePayload } from "@t3tools/contracts/project";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadIntent,
} from "@t3tools/contracts/orchestratorMcp";
import { RepoCapExemption } from "@t3tools/contracts/repoCap";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "@t3tools/contracts/sourceControl";
import { McpAttachmentInput } from "../attachment/input.ts";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as MemoryAdmission from "../../../resourceTelemetry/MemoryAdmission.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Tool, Toolkit } from "effect/ai";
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
const ProjectListTool = Tool.make("t3_project_list", {
  ...shared,
  description: "List projects. Pages can shift.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(Project),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("t3_project_read", {
  ...shared,
  description: "Read one project: workspace and saved scripts.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("t3_project_create", {
  ...shared,
  description:
    "Register a project folder. `createWorkspaceRootIfMissing` creates it; a registered folder is rejected. No `workspaceRoot`: makes a git repo from `title` with README, icon, first commit (`commitError` on failure; project still exists). Clone first with `t3_project_clone` if needed.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProjectCreatePayload.fields,
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [
    ...shared.dependencies,
    ManagedProjectFolders.ManagedProjectFolders,
    ProviderRegistry.ProviderRegistry,
  ],
}).annotate(Tool.Destructive, true);
const ProjectUpdateTool = Tool.make("t3_project_update", {
  ...shared,
  description: "Update one project's settings. Omitted fields are unchanged.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    // Order keys only make sense next to their neighbors' keys, which agents never see.
    ...ProjectUpdatePayload.mapFields(Struct.omit(["orderKey"])).fields,
  }),
  dependencies: [...shared.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);
const ProjectDeleteTool = Tool.make("t3_project_delete", {
  ...shared,
  description: "Delete one project. Nonempty needs `force: true`. Folder on disk stays.",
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
  description:
    "Clone a repository (`destinationPath` new or empty). Register after with `t3_project_create`, with the same `environmentId`.",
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
/** As stored, except that a new worktree may leave its base to the project's default branch. */
const LaunchWorkspaceStrategy = OrchestrationV2ThreadLaunchWorkspaceStrategy.mapMembers(
  ([root, existingWorktree, worktree]) => [
    root,
    existingWorktree,
    worktree.mapFields(({ preferredRemote: _peerRemote, exactCommit: _peerCommit, ...fields }) => ({
      ...fields,
      baseRef: Schema.optional(fields.baseRef),
    })),
  ],
);
export type LaunchWorkspaceStrategy = typeof LaunchWorkspaceStrategy.Type;
/** The id a linked environment gives the thread of a delegated task it launches here. */
const REMOTE_DELEGATE_THREAD_ID = /^remote-delegate:[0-9a-f]{64}$/;
const ThreadLaunchTool = Tool.make("t3_thread_launch", {
  ...shared,
  description:
    "Start a top-level thread in its workspace with `message`. Project, model and modes default to yours. Outside a thread pass `projectId` or `scratch`. Your modes are the ceiling. Retry with the same `clientRequestId`. Use `t3_thread_read` or `t3_thread_wait` and share its `link`.",
  parameters: Schema.Struct({
    ...ThreadWork.fields,
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(ModelSelection).annotate({
      description: "Explicit model and options.",
    }),
    auto: Schema.optional(
      Schema.Union([
        Schema.Boolean,
        // Only linked environments exchange these phases. Older boolean/object-only peers reject them.
        Schema.fromJsonString(
          Schema.Union([
            Schema.Struct({
              quotaAware: Schema.Literal("preview"),
              seat: Schema.optional(LinkedWorkflowSeat),
              options: Schema.optional(Schema.Array(ProviderOptionSelection)),
            }),
            Schema.Struct({
              quotaAware: Schema.Literal("confirm"),
              selection: CanonicalModelSelection,
              binding: QuotaProfileBinding,
            }),
          ]),
        ),
        Schema.Struct({
          quotaAware: Schema.Literal(true),
          options: Schema.optional(Schema.Array(ProviderOptionSelection)),
        }),
      ]).annotate({
        description:
          "Omit to inherit. true uses destination Auto. {quotaAware:true} requires quota-aware Auto.",
      }),
    ),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    intent: Schema.optional(OrchestratorMcpThreadIntent),
    workspaceStrategy: Schema.optional(
      LaunchWorkspaceStrategy.annotate({
        description:
          "'root' (default) uses the project checkout. 'worktree' creates a clean checkout from `baseRef`: honor a requested base, else the default branch as `remote/branch` (e.g. `origin/main`) with `startFromOrigin: true`, or the local default branch without a remote. Stacked or dependent work, or required unpublished commits: local base with `startFromOrigin: false`. 'existing_worktree' binds a project `worktreePath`.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    attachments: Schema.optional(
      Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8)).annotate({
        description: "Pending uploads, or `{ id }` to forward one already in your thread.",
      }),
    ),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `t3_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    scopeKey: Schema.optional(SpawnScopeKey).annotate({
      description:
        "Names the work, such as a work item id. While an open thread in the project carries this key, you get that thread back instead of a new one. A launch with a key runs in this environment.",
    }),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optional(
      OrchestrationV2DelegatedFrom.mapFields(Struct.omit(["reviewHead"])),
    ),
    /** A linked delegate requires this exact worktree base. */
    requiredWorktreeCommit: Schema.optional(DelegatedWorktreeCommit),
    /**
     * Set by a linked environment whose delegated review records the verdict its first turn submits
     * for this head, which `t3_thread_wait` reports; a peer that cannot report it refuses the launch.
     */
    reviewHead: Schema.optional(DelegatedWorktreeCommit),
    /** Set by a linked environment that recorded its delegated task before launching it here; ignored otherwise. */
    launchId: Schema.optional(Schema.String.check(Schema.isPattern(REMOTE_DELEGATE_THREAD_ID))),
    /** Set by a linked environment for the `modelSelection` options its delegated task inherited rather than named; ignored otherwise. */
    inheritedOptionIds: Schema.optional(Schema.Array(Schema.String)),
    /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
    matchedRemote: Schema.optional(TrimmedNonEmptyString),
    capExemption: Schema.optional(RepoCapExemption),
    /** Set by a linked environment launching its agent's delegated task here, for the repo cap; ignored otherwise. */
    delegatedRole: Schema.optional(DelegatedTaskRole),
    /** A linked delegate's role and named overrides, resolved against this environment's settings. */
    delegatedTaskRole: Schema.optional(
      Schema.Struct({
        role: DelegatedTaskRole,
        options: Schema.optional(Schema.Array(ProviderOptionSelection)),
        auto: Schema.optional(Schema.Literal(false)),
      }),
    ),
  }),
  success: Schema.Struct({
    quotaBinding: Schema.optional(QuotaProfileBinding),
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
    /** The linked machine a worktree launch that named none was placed on, least loaded. */
    environmentId: Schema.optional(EnvironmentId),
    existingForScopeKey: Schema.optional(Schema.Literal(true)).annotate({
      description:
        "This thread was already open for your `scopeKey`; `message` and `attachments` were not sent. Use `t3_thread_send` to add to it.",
    }),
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
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    DocumentText.DocumentText,
    MemoryAdmission.MemoryAdmission,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
);
