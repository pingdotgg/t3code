import { GitCommandError } from "@t3tools/contracts/git";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Project from "../../../project/ProjectService.ts";
import * as WorktreeManagement from "../../../vcs/WorktreeManagement.ts";
import { readThread, unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { WorktreeToolkit } from "./tools.ts";

const requireWorktree = Effect.gen(function* () {
  const context = yield* McpInvocationContext.McpInvocationContext;
  if (!context.capabilities.has("worktree")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential cannot access worktrees.",
    });
  }
});

const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const worktreeFailure = (error: GitCommandError) =>
  isMcpFailure(error.cause)
    ? error.cause
    : new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail });

const handlers = {
  t3_worktree_inventory: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireWorktree;
      const service = yield* WorktreeManagement.WorktreeManagement;
      return yield* service.listWorktrees(input).pipe(Effect.mapError(worktreeFailure));
    }),
  ),
  t3_worktree_remove: McpToolAccess.writesEnvironment(({ confirm, ...input }, check) =>
    Effect.gen(function* () {
      yield* requireWorktree;
      if (confirm !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Set confirm to true only after the user confirms removal of this checkout.",
        });
      }
      const authorize = check.pipe(
        Effect.flatMap((caller) => {
          if (callerLinkOrigin(caller) !== undefined) {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "Remove a checkout from its host. A linked environment cannot remove it.",
              }),
            );
          }
          if ((caller.scope.runtimeModeCeiling ?? "full-access") !== "full-access") {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "The administrator's runtime mode limit prevents worktree removal.",
              }),
            );
          }
          return Effect.void;
        }),
      );
      yield* authorize;
      const service = yield* WorktreeManagement.WorktreeManagement;
      const beforeRemove = authorize.pipe(
        Effect.provide(yield* Effect.context<Effect.Services<typeof check>>()),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "authorizeWorktreeRemoval",
              command: "git worktree remove",
              cwd: input.path,
              detail: cause.message,
              cause,
            }),
        ),
      );
      return yield* service
        .cleanupWorktree(input, beforeRemove)
        .pipe(Effect.mapError(worktreeFailure));
    }),
  ),
  t3_worktree_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireWorktree;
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
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);
