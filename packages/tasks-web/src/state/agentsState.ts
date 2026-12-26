import type {
  TaskAgent,
  TaskAgentRun,
  TaskAgentRunSearchInput,
  TaskAgentSearchInput,
} from "@t3tools/tasks-contracts/v1";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import type { TasksWebAccess, TasksWebRpcClient } from "../rpc/index.ts";
import { reuseRows, sameEnvironmentStatuses } from "./recent.ts";
import { isDisconnectError } from "./taskPageLoader.ts";

export type ScopedTaskAgent = TaskAgent & {
  readonly environmentId: EnvironmentId;
  readonly projectName: string | null;
};

export type ScopedTaskAgentRun = TaskAgentRun & {
  readonly environmentId: EnvironmentId;
};

export type EnvironmentAgentsState =
  | {
      readonly status: "loading";
      readonly agents: ReadonlyArray<ScopedTaskAgent>;
      readonly runs: ReadonlyArray<ScopedTaskAgentRun>;
    }
  | {
      readonly status: "ready";
      readonly agents: ReadonlyArray<ScopedTaskAgent>;
      readonly runs: ReadonlyArray<ScopedTaskAgentRun>;
    }
  | {
      readonly status: "unavailable";
      readonly agents: ReadonlyArray<ScopedTaskAgent>;
      readonly runs: ReadonlyArray<ScopedTaskAgentRun>;
      readonly message: string;
    }
  | {
      readonly status: "error";
      readonly agents: ReadonlyArray<ScopedTaskAgent>;
      readonly runs: ReadonlyArray<ScopedTaskAgentRun>;
      readonly message: string;
    };

export interface AgentsDataState {
  readonly byEnvironment: Readonly<Record<string, EnvironmentAgentsState>>;
  readonly agents: ReadonlyArray<ScopedTaskAgent>;
  readonly runs: ReadonlyArray<ScopedTaskAgentRun>;
}

export interface AgentsStateTarget {
  readonly environmentId: EnvironmentId;
  readonly client: TasksWebRpcClient;
  readonly access: TasksWebAccess;
  readonly agentSearch?: TaskAgentSearchInput;
  readonly runSearch?: TaskAgentRunSearchInput;
  readonly projectNameById?: ReadonlyMap<ProjectId, string>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : "Failed to load task agents.";
}

export async function loadAgentsState(
  targets: ReadonlyArray<AgentsStateTarget>,
  previous?: AgentsDataState,
): Promise<AgentsDataState> {
  const entries = await Promise.all(
    targets.map(async (target): Promise<readonly [string, EnvironmentAgentsState]> => {
      const prior = previous?.byEnvironment[target.environmentId];
      const previousAgents = prior?.agents ?? [];
      const previousRuns = prior?.runs ?? [];
      if (!target.access.canReadAgents) {
        // An access probe still running is not an answer: the page waits for it.
        return [
          target.environmentId,
          target.access.availability === "loading"
            ? { status: "loading", agents: previousAgents, runs: previousRuns }
            : {
                status: "unavailable",
                agents: previousAgents,
                runs: previousRuns,
                message: target.access.reason,
              },
        ];
      }
      const [agentsResult, runsResult] = await Promise.allSettled([
        // Archived workers too: the Workers page lists them, and runs keep their names.
        target.client.agents.search(target.agentSearch ?? { limit: 200, includeArchived: true }),
        target.client.agents.searchRuns(target.runSearch ?? { limit: 500 }),
      ]);
      const agents =
        agentsResult.status === "fulfilled"
          ? agentsResult.value.agents.map((agent) => ({
              ...agent,
              environmentId: target.environmentId,
              projectName:
                agent.projectId === null
                  ? null
                  : (target.projectNameById?.get(agent.projectId) ?? null),
            }))
          : previousAgents;
      const runs =
        runsResult.status === "fulfilled"
          ? runsResult.value.runs.map((run) => ({
              ...run,
              environmentId: target.environmentId,
            }))
          : previousRuns;
      // Runs alone would show "No agents yet" for a list that failed to load.
      if (agentsResult.status === "fulfilled") {
        return [target.environmentId, { status: "ready", agents, runs }];
      }
      // A computer that went away waits like one still probed; its reconnect loads it again.
      if (isDisconnectError(agentsResult.reason)) {
        return [target.environmentId, { status: "loading", agents, runs }];
      }
      return [
        target.environmentId,
        {
          status: "error",
          agents,
          runs,
          message: errorMessage(
            agentsResult.status === "rejected"
              ? agentsResult.reason
              : runsResult.status === "rejected"
                ? runsResult.reason
                : undefined,
          ),
        },
      ];
    }),
  );
  const byEnvironment = Object.fromEntries(entries);
  const agents = entries
    .flatMap(([, state]) => state.agents)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const runs = entries
    .flatMap(([, state]) => state.runs)
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  return { byEnvironment, agents, runs };
}

const agentRowKey = (row: { readonly environmentId: string; readonly id: string }) =>
  `${row.environmentId}:${row.id}`;

/** `next` with the unchanged agents and runs of `previous`, or `previous` itself when nothing changed. */
export function reuseAgentsState(
  previous: AgentsDataState,
  next: AgentsDataState,
): AgentsDataState {
  const agents = reuseRows(previous.agents, next.agents, agentRowKey);
  const runs = reuseRows(previous.runs, next.runs, agentRowKey);
  if (
    agents === previous.agents &&
    runs === previous.runs &&
    sameEnvironmentStatuses(previous.byEnvironment, next.byEnvironment)
  )
    return previous;
  return { ...next, agents, runs };
}

/** Only the environments `readable` allows, for showing kept data before a load answers. */
export function readableAgentsState(
  state: AgentsDataState,
  readable: (environmentId: string) => boolean,
): AgentsDataState {
  const environments = Object.keys(state.byEnvironment);
  if (environments.every(readable)) return state;
  return {
    byEnvironment: Object.fromEntries(
      Object.entries(state.byEnvironment).filter(([environmentId]) => readable(environmentId)),
    ),
    agents: state.agents.filter((agent) => readable(agent.environmentId)),
    runs: state.runs.filter((run) => readable(run.environmentId)),
  };
}
