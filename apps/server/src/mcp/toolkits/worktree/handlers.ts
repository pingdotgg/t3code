import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { WorktreeMcpFailure } from "@t3tools/contracts/worktreeMcp";
import * as Option from "effect/Option";
import * as Project from "../../../project/ProjectService.ts";
import * as WorktreeDependencies from "../../../workspace/WorktreeDependencies.ts";
import { readThread, unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { WorktreeToolkit } from "./tools.ts";

const requireThreadWorktreeCapability = Effect.gen(function* () {
  const context = yield* McpInvocationContext.McpInvocationContext;
  if (!context.capabilities.has("worktree")) {
    return yield* new WorktreeMcpFailure({
      code: "capability_denied",
      message: "This credential cannot access worktree capabilities.",
    });
  }
  if (context.thread === undefined) {
    return yield* new WorktreeMcpFailure({
      code: "thread_credential_required",
      message: "This tool acts as the calling T3 thread and needs an agent running inside T3 Code.",
    });
  }
  return context.thread.threadId;
});

const handlers = {
  t3_worktree_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const context = yield* McpInvocationContext.McpInvocationContext;
      if (!context.capabilities.has("worktree"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot inspect worktrees.",
        });
      const { threadId, ...refs } = input;
      const {
        projection: { thread },
      } = yield* readThread(threadId);
      const projects = yield* Project.ProjectService;
      const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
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
  t3_worktree_handoff: McpToolAccess.actsAsCaller((input, activeRunId) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.handoff(scope, input, activeRunId);
    }),
  ),
  t3_worktree_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.status(scope);
    }),
  ),
  t3_worktree_install_dependencies: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* requireThreadWorktreeCapability;
      const service = yield* WorktreeDependencies.WorktreeDependencies;
      return yield* service.installForThread(threadId);
    }),
  ),
  t3_worktree_artifacts: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* requireThreadWorktreeCapability;
      const service = yield* WorktreeDependencies.WorktreeDependencies;
      return yield* service.reviewArtifactsForThread(threadId);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);
