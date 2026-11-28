import {
  WS_METHODS,
  ThreadId,
  type AuthSessionId,
  type EnvironmentAuthorizationError,
  type ProjectId,
  type ProviderInstanceId,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRotateWebhookTokenInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  scheduledTaskIdForCommand,
  type ScheduledTaskService,
} from "../scheduledTasks/ScheduledTaskService.ts";
import { assertLocalAgentRpcExecutionAllowed } from "./hubOnly.ts";
import type { TeamService } from "./TeamService.ts";

export function makeScheduledTaskMutationHandlers({
  teamService,
  scheduledTasks,
  currentSessionId,
  assertTeamProviderAllowedForProject,
}: {
  readonly teamService: TeamService["Service"];
  readonly scheduledTasks: ScheduledTaskService["Service"];
  readonly currentSessionId: AuthSessionId;
  readonly assertTeamProviderAllowedForProject: (
    projectId: ProjectId,
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, EnvironmentAuthorizationError>;
}) {
  return {
    [WS_METHODS.scheduledTasksUpsert]: Effect.fn("Ws.scheduledTasksUpsert")(function* (
      input: ScheduledTaskUpsertInput,
    ) {
      const targetId =
        input.id ??
        (input.commandId !== undefined ? scheduledTaskIdForCommand(input.commandId) : undefined);
      const existingTask =
        targetId !== undefined
          ? ((yield* scheduledTasks.list()).tasks.find((candidate) => candidate.id === targetId) ??
            null)
          : null;
      const teamMetaPlan = yield* teamService.authorizeScheduledTaskUpsert({
        sessionId: currentSessionId,
        input,
        existingTask,
      });
      yield* assertTeamProviderAllowedForProject(input.projectId, input.modelSelection.instanceId);
      const saved = yield* scheduledTasks.upsert(
        input,
        Option.isSome(teamMetaPlan) ? { teamMeta: teamMetaPlan.value } : undefined,
      );
      return saved;
    }),
    [WS_METHODS.scheduledTasksSetEnabled]: (input: ScheduledTaskSetEnabledInput) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
                { action: !input.enabled && existing?.enabled ? "pause" : "manage" },
              );
              const result = yield* scheduledTasks.setEnabled(input);
              if (!result.task.webhook) return result;
              const canReadWebhook = yield* teamService
                .assertCanReadScheduledTaskWebhooks(
                  currentSessionId,
                  input.id,
                  result.task.threadId,
                )
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
              if (canReadWebhook) return result;
              const { webhook: _redacted, ...task } = result.task;
              return { task };
            }),
          ),
        ),
      ),
    [WS_METHODS.scheduledTasksDelete]: (input: ScheduledTaskDeleteInput) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
                { action: "delete" },
              );
              return yield* scheduledTasks.delete(input);
            }),
          ),
        ),
      ),
    [WS_METHODS.scheduledTasksRunNow]: (input: ScheduledTaskRunNowInput) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(assertLocalAgentRpcExecutionAllowed),
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
                { isRunNow: true },
              );
              return yield* scheduledTasks.runNow(input);
            }),
          ),
        ),
      ),
    [WS_METHODS.scheduledTasksRotateWebhookToken]: (input: ScheduledTaskRotateWebhookTokenInput) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
              );
              return yield* scheduledTasks.rotateWebhookToken(input);
            }),
          ),
        ),
      ),
  };
}
