import { OrchestratorMcpFailure, type ProjectId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProvisioningService from "../../../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import * as KnownWorkspaces from "../../../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import {
  newCommandId,
  readCaller,
  readThread,
  requireOptionalService,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { WorktreeToolkit } from "./tools.ts";

const invalidVcs = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const requireWorktreeCap = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("worktree")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential cannot inspect or modify worktrees.",
    });
  }
  return scope;
});

const resolveVcsCwd = Effect.fn("mcp.worktree.resolveVcsCwd")(function* (input: {
  readonly cwd?: string | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly threadId?: ThreadId | undefined;
}) {
  if (input.cwd !== undefined) {
    const known = yield* requireOptionalService(KnownWorkspaces.KnownWorkspaces, "KnownWorkspaces");
    if (!(yield* known.containsPath(input.cwd))) {
      return yield* invalidVcs("The requested cwd is outside every registered project/worktree.");
    }
    return input.cwd;
  }
  if (input.threadId !== undefined) {
    const { projection } = yield* readThread(input.threadId);
    if (projection.thread.worktreePath !== null) return projection.thread.worktreePath;
    const projects = yield* Project.ProjectService;
    const project = yield* projects
      .getById(projection.thread.projectId)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return yield* invalidVcs("Project not found.");
    return project.value.workspaceRoot;
  }
  const caller = yield* readCaller();
  const projectId = yield* resolveProjectId(caller, input.projectId);
  if (input.projectId === undefined && caller.caller?.worktreePath != null) {
    return caller.caller.worktreePath;
  }
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalidVcs("Project not found.");
  return project.value.workspaceRoot;
});

const projectCommandsForVcsCall = Effect.gen(function* () {
  const caller = yield* readCaller();
  const settings = yield* requireOptionalService(
    ServerSettings.ServerSettingsService,
    "ServerSettingsService",
  );
  const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
  return caller.caller !== undefined
    ? TaskFolders.projectCommandsForAgent(caller.caller.linkOrigin, caller.caller, maxRuntimeMode)
    : TaskFolders.projectCommandsForAgent(
        undefined,
        { runtimeMode: caller.limits.runtimeMode, interactionMode: caller.limits.interactionMode },
        maxRuntimeMode,
      );
});

const handlers = {
  mn_worktree_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireWorktreeCap;
      const { threadId, ...refs } = input;
      const {
        projection: { thread },
      } = yield* readThread(threadId);
      const projects = yield* Project.ProjectService;
      const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project)) return yield* invalidVcs("The project was not found.");
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service
        .listRefs({
          ...refs,
          worktreePath: thread.worktreePath,
          workspaceRoot: project.value.workspaceRoot,
        })
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  mn_worktree_handoff: McpToolAccess.actsAsCaller((input, activeRunId) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.handoff(scope, input, activeRunId);
    }),
  ),
  mn_worktree_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.status(scope);
    }),
  ),
  mn_vcs_worktree: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      yield* requireWorktreeCap;
      const cwd = yield* resolveVcsCwd(input);
      const projectCommands = yield* projectCommandsForVcsCall;
      const taskFolders = yield* requireOptionalService(TaskFolders.TaskFolders, "TaskFolders");
      const gitWorkflow = yield* requireOptionalService(
        GitWorkflowService.GitWorkflowService,
        "GitWorkflowService",
      );
      if (input.action === "create") {
        if (input.refName === undefined) {
          return yield* invalidVcs("create requires refName.");
        }
        if (input.path !== undefined) {
          const known = yield* requireOptionalService(
            KnownWorkspaces.KnownWorkspaces,
            "KnownWorkspaces",
          );
          if (!(yield* known.containsPath(input.path))) {
            return yield* invalidVcs("The requested worktree path is outside known workspaces.");
          }
        }
        const payload = {
          cwd,
          refName: input.refName,
          ...(input.newRefName === undefined ? {} : { newRefName: input.newRefName }),
          ...(input.baseRefName === undefined ? {} : { baseRefName: input.baseRefName }),
          path: input.path ?? null,
        };
        const created = yield* taskFolders
          .createForProjectFolder(payload, { projectCommands })
          .pipe(
            Effect.filterOrElse(
              (result) => result !== null,
              () => gitWorkflow.createWorktree(payload),
            ),
            Effect.mapError((error) => invalidVcs(error.message)),
          );
        return { result: created };
      }
      if (input.path === undefined) {
        return yield* invalidVcs("remove requires path.");
      }
      const known = yield* requireOptionalService(
        KnownWorkspaces.KnownWorkspaces,
        "KnownWorkspaces",
      );
      if (!(yield* known.containsPath(input.path))) {
        return yield* invalidVcs("The worktree path to remove is outside known workspaces.");
      }
      yield* taskFolders
        .removeWorktree({
          cwd,
          path: input.path,
          force: input.force === true,
          projectCommands,
        })
        .pipe(Effect.mapError((error) => invalidVcs(error.message)));
      return { result: { removed: true, path: input.path } };
    }),
  ),
  mn_vcs_git: McpToolAccess.either(
    (input) => input.action === "status" || input.action === "resolve_pr",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* requireWorktreeCap;
        const cwd = yield* resolveVcsCwd(input);
        const gitWorkflow = yield* requireOptionalService(
          GitWorkflowService.GitWorkflowService,
          "GitWorkflowService",
        );
        if (input.action === "status") {
          const broadcasterOpt = yield* Effect.serviceOption(
            VcsStatusBroadcaster.VcsStatusBroadcaster,
          );
          const status = Option.isSome(broadcasterOpt)
            ? yield* broadcasterOpt.value
                .getStatus({ cwd })
                .pipe(Effect.mapError((error) => invalidVcs(error.message)))
            : yield* gitWorkflow
                .status({ cwd })
                .pipe(Effect.mapError((error) => invalidVcs(error.message)));
          return { result: status };
        }
        if (input.reference === undefined) {
          return yield* invalidVcs("resolve_pr requires reference.");
        }
        const pr = yield* gitWorkflow
          .resolvePullRequest({ cwd, reference: input.reference })
          .pipe(Effect.mapError((error) => invalidVcs(error.message)));
        return { result: pr };
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        yield* requireWorktreeCap;
        const gitWorkflow = yield* requireOptionalService(
          GitWorkflowService.GitWorkflowService,
          "GitWorkflowService",
        );
        if (input.action === "init") {
          const cwd = yield* resolveVcsCwd(input);
          const provisioning = yield* requireOptionalService(
            VcsProvisioningService.VcsProvisioningService,
            "VcsProvisioningService",
          );
          yield* provisioning
            .initRepository({
              cwd,
              ...(input.kind === undefined ? {} : { kind: input.kind }),
            })
            .pipe(Effect.mapError((error) => invalidVcs(error.message)));
          return { result: { initialized: true, cwd } };
        }
        const cwd = yield* resolveVcsCwd(input);
        switch (input.action) {
          case "pull":
            return {
              result: yield* gitWorkflow
                .pullCurrentBranch(cwd)
                .pipe(Effect.mapError((error) => invalidVcs(error.message))),
            };
          case "create_ref": {
            if (input.refName === undefined)
              return yield* invalidVcs("create_ref requires refName.");
            return {
              result: yield* gitWorkflow
                .createRef({
                  cwd,
                  refName: input.refName,
                  ...(input.switchRef === undefined ? {} : { switchRef: input.switchRef }),
                })
                .pipe(Effect.mapError((error) => invalidVcs(error.message))),
            };
          }
          case "switch_ref": {
            if (input.refName === undefined)
              return yield* invalidVcs("switch_ref requires refName.");
            return {
              result: yield* gitWorkflow
                .switchRef({ cwd, refName: input.refName })
                .pipe(Effect.mapError((error) => invalidVcs(error.message))),
            };
          }
          case "stacked_action": {
            if (input.stackedAction === undefined) {
              return yield* invalidVcs("stacked_action requires stackedAction.");
            }
            const actionId = yield* newCommandId();
            const nonEmptyFiles =
              input.filePaths !== undefined && input.filePaths.length > 0
                ? ([input.filePaths[0]!, ...input.filePaths.slice(1)] as [
                    (typeof input.filePaths)[number],
                    ...Array<(typeof input.filePaths)[number]>,
                  ])
                : undefined;
            return {
              result: yield* gitWorkflow
                .runStackedAction({
                  actionId,
                  cwd,
                  action: input.stackedAction,
                  ...(input.commitMessage === undefined
                    ? {}
                    : { commitMessage: input.commitMessage }),
                  ...(input.featureBranch === undefined
                    ? {}
                    : { featureBranch: input.featureBranch }),
                  ...(input.expectedBranch === undefined
                    ? {}
                    : { expectedBranch: input.expectedBranch }),
                  ...(nonEmptyFiles === undefined ? {} : { filePaths: nonEmptyFiles }),
                  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                  ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
                })
                .pipe(Effect.mapError((error) => invalidVcs(error.message))),
            };
          }
          default:
            return yield* invalidVcs("Unsupported write action.");
        }
      }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);
