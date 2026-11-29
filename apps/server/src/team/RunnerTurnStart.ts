import type {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { McpTeamAutomationPrincipal } from "../mcp/McpInvocationContext.ts";
import * as RunnerBinding from "./RunnerBinding.ts";
import type { TeamRepository } from "./TeamRepository.ts";

class RunnerTurnAuthorizationError extends Schema.TaggedError<RunnerTurnAuthorizationError>()(
  "RunnerTurnAuthorizationError",
  { message: Schema.String },
) {}

export const claimScheduledRunnerTurn = Effect.fn("Team.claimScheduledRunnerTurn")(
  function* (input: {
    readonly repository: TeamRepository["Service"] | undefined;
    readonly store: ServerSecretStore.ServerSecretStore["Service"] | undefined;
    readonly taskId: ScheduledTaskId | null;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly messageId: MessageId;
    readonly providerInstanceId: ProviderInstanceId;
  }) {
    if (input.taskId === null || input.repository === undefined) return null;
    const taskTeamId = yield* input.repository.getRunnerTaskTeam(input.taskId);
    if (taskTeamId === null) return null;
    const unavailable = new RunnerTurnAuthorizationError({
      message: "The attached runner has no authorization for this scheduled turn.",
    });
    const store = input.store;
    if (store === undefined) return yield* unavailable;
    const binding = yield* RunnerBinding.readRunnerBinding(store);
    const turnId = `msg:${input.messageId}`;
    const plan = yield* RunnerBinding.lookupPreparedRunnerTurn(store, input.threadId, turnId);
    const release = RunnerBinding.abandonPreparedRunnerTurn(store, turnId);
    if (
      Option.isNone(binding) ||
      plan === null ||
      plan.teamId !== taskTeamId ||
      plan.request.taskId !== input.taskId ||
      plan.request.projectId !== input.projectId ||
      plan.request.providerInstanceId !== input.providerInstanceId ||
      plan.teamId !== binding.value.teamId ||
      plan.teamServerUrl !== binding.value.teamServerUrl
    ) {
      yield* release;
      return yield* unavailable;
    }
    if (
      !(yield* RunnerBinding.validatePreparedRunnerTurn(binding.value, plan, {
        runId: input.runId,
      }))
    ) {
      yield* release;
      return yield* new RunnerTurnAuthorizationError({
        message: "The team hub revoked authorization for this scheduled turn.",
      });
    }
    RunnerBinding.activateRunnerTurn(store, plan);
    const teamAutomation: McpTeamAutomationPrincipal | undefined =
      plan.authorKind === "team_automation"
        ? {
            taskId: input.taskId,
            teamId: plan.teamId,
            projectId: input.projectId,
            environmentId: plan.environmentId,
            viewId: plan.viewId,
            mcpAccessLevel: plan.mcpAccessLevel,
          }
        : undefined;
    return { plan, release, teamAutomation };
  },
);
