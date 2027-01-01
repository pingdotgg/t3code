import type { ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  type VcsListRefsInput,
  type VcsListRefsResult,
} from "@t3tools/contracts/git";
import {
  WorktreeMcpFailure,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
  type WorktreeMcpStatusResult,
} from "@t3tools/contracts/worktreeMcp";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadWorktreePromotionService from "../project/ThreadWorktreePromotionService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";

export class WorktreeMcpService extends Context.Service<
  WorktreeMcpService,
  {
    readonly handoff: (
      scope: McpInvocationScope,
      input: WorktreeMcpHandoffInput,
      activeRunId: RunId | null,
    ) => Effect.Effect<WorktreeMcpHandoffResult, WorktreeMcpFailure>;
    readonly status: (
      scope: McpInvocationScope,
    ) => Effect.Effect<WorktreeMcpStatusResult, WorktreeMcpFailure>;
    readonly listRefs: (
      input: Omit<VcsListRefsInput, "cwd"> & {
        readonly worktreePath: string | null;
        readonly workspaceRoot: string;
      },
    ) => Effect.Effect<VcsListRefsResult, GitCommandError | PlatformError.PlatformError>;
  }
>()("t3/mcp/WorktreeMcpService") {}

function failure(code: WorktreeMcpFailure["code"], message: string): WorktreeMcpFailure {
  return new WorktreeMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

const asOperationFailed = (prefix: string) =>
  Effect.mapError((error: unknown) =>
    failure("operation_failed", `${prefix}: ${errorMessage(error)}`),
  );

const isGitCommandError = Schema.is(GitCommandError);

function mapPromotionError(
  error: ThreadWorktreePromotionService.ThreadWorktreePromotionError,
): WorktreeMcpFailure {
  const code: WorktreeMcpFailure["code"] =
    error.code === "promotion_in_progress" ? "handoff_in_progress" : error.code;
  // The app's text for an unrecognized Git failure leaves out what Git was doing.
  return failure(
    code,
    isGitCommandError(error.cause) && error.cause.reason === undefined
      ? `${error.reason.replace(/\.$/, "")}: ${error.cause.detail}`
      : error.reason,
  );
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const worktreePromotion = yield* ThreadWorktreePromotionService.ThreadWorktreePromotionService;

  const requireThreadScope = (scope: McpInvocationScope) =>
    scope.thread === undefined
      ? Effect.fail(
          failure(
            "thread_credential_required",
            "Worktree handoff and status act as the calling T3 thread, so they need an agent running inside T3 Code.",
          ),
        )
      : Effect.succeed(scope as McpThreadInvocationScope);

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("worktree")
      ? Effect.void
      : Effect.fail(
          failure("capability_denied", "This MCP credential does not grant worktree capabilities."),
        );

  const loadThread = (scope: McpThreadInvocationScope) =>
    threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError"
          ? failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`)
          : failure(
              "operation_failed",
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
            ),
      ),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`),
      ),
    );

  const loadProject = (scope: McpThreadInvocationScope, projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      asOperationFailed(`Unable to read project ${projectId}`),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${scope.thread.threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const readDefaultStartFromOrigin = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed("Unable to read server settings"),
    );

  const handoff: WorktreeMcpService["Service"]["handoff"] = Effect.fn("WorktreeMcpService.handoff")(
    function* (callerScope, input, activeRunId) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const outcome = yield* worktreePromotion
        .promote({
          threadId: scope.thread.threadId,
          caller: {
            kind: "agent",
            providerSessionId: scope.thread.providerSessionId,
            resumeRunId: activeRunId,
          },
          branch: input.branch,
          ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
          ...(input.startFromOrigin === undefined
            ? {}
            : { startFromOrigin: input.startFromOrigin }),
          ...(input.runSetupScript === undefined ? {} : { runSetupScript: input.runSetupScript }),
        })
        .pipe(Effect.mapError(mapPromotionError));

      const result: WorktreeMcpHandoffResult = {
        worktreePath: outcome.worktreePath,
        branch: outcome.branch,
        baseRef: outcome.baseRef,
        startedFromOrigin: outcome.startedFromOrigin,
        setupScript: outcome.setupScript,
        continuation: outcome.continuation,
        note: `${
          outcome.continuation.status === "scheduled"
            ? "Handoff recorded. Changing the workspace ends this provider turn. The follow-up runs in the worktree and picks up the conversation. The worktree stays after the thread is deleted."
            : "Handoff recorded. The next message runs in the worktree. The worktree stays after the thread is deleted."
        }${
          outcome.setupBlockedByAccessMode
            ? " Project setup scripts do not run for a handoff from a thread below Full access."
            : ""
        }${outcome.leftOutDetail === undefined ? "" : ` ${outcome.leftOutDetail}`}`,
      };
      return result;
    },
  );

  const status: WorktreeMcpService["Service"]["status"] = Effect.fn("WorktreeMcpService.status")(
    function* (callerScope) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const projection = yield* loadThread(scope);
      const project = yield* loadProject(scope, projection.thread.projectId);

      const defaultStartFromOrigin = yield* readDefaultStartFromOrigin(project.id);
      const { worktreePath, branch: recordedBranch } = projection.thread;
      // The record follows HEAD only while a client watches it or at turn end; ask Git instead.
      const checkedOutBranch =
        worktreePath === null
          ? null
          : yield* gitWorkflow.currentBranch(worktreePath).pipe(Effect.orElseSucceed(() => null));
      if (
        worktreePath !== null &&
        checkedOutBranch !== null &&
        checkedOutBranch !== recordedBranch
      ) {
        // Publishing the branch lets WorktreeBranchSync update every thread on this worktree.
        yield* vcsStatusBroadcaster.refreshAfterCheckout(worktreePath);
      }

      const result: WorktreeMcpStatusResult = {
        attached: worktreePath !== null,
        worktreePath,
        branch: checkedOutBranch ?? recordedBranch,
        projectWorkspaceRoot: project.workspaceRoot,
        defaultStartFromOrigin,
      };
      return result;
    },
  );

  const listRefs: WorktreeMcpService["Service"]["listRefs"] = Effect.fn(
    "WorktreeMcpService.listRefs",
  )(function* ({ worktreePath, workspaceRoot, ...refs }) {
    // Storage cleanup removes a worktree but keeps its path on the thread; leftovers can keep the folder.
    if (
      worktreePath !== null &&
      worktreePath !== workspaceRoot &&
      (yield* fileSystem.exists(worktreePath))
    ) {
      const worktreeRefs = yield* gitWorkflow.listRefs({ ...refs, cwd: worktreePath });
      if (worktreeRefs.isRepo) {
        return worktreeRefs;
      }
    }
    return yield* gitWorkflow.listRefs({ ...refs, cwd: workspaceRoot });
  });

  return WorktreeMcpService.of({ handoff, status, listRefs });
});

export const layer: Layer.Layer<
  WorktreeMcpService,
  never,
  | FileSystem.FileSystem
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | ThreadWorktreePromotionService.ThreadWorktreePromotionService
> = Layer.effect(WorktreeMcpService, make);
