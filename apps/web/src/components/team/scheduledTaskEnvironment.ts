import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import {
  resolveOwningTeamEnvironment,
  resolveTeamScheduledTaskMeta,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";

export function scheduledTaskEnvironment(
  environmentId: EnvironmentId,
  teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>,
) {
  const owner = resolveOwningTeamEnvironment({ environmentId, teamStates });
  return {
    rpcEnvironmentId: owner?.teamEnvironmentId ?? environmentId,
    teamState: owner?.teamState,
  };
}

export function taskRunsOnEnvironment(
  task: ScheduledTask,
  environmentId: EnvironmentId,
  teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>,
) {
  const { rpcEnvironmentId, teamState } = scheduledTaskEnvironment(environmentId, teamStates);
  return (
    (resolveTeamScheduledTaskMeta(teamState, task.id)?.environmentId ?? rpcEnvironmentId) ===
    environmentId
  );
}
