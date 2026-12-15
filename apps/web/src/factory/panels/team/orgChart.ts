import type { FactoryStatus } from "../../types";

/** A teammate or subagent shown under the worker it reports to. */
export interface TeamChild {
  readonly key: string;
  readonly title: string;
  readonly crew: string | null;
  readonly model: string | null;
  readonly state: string;
}

export interface TeamSeat {
  readonly id: string;
  readonly name: string;
  readonly crew: string | null;
  readonly model: string | null;
  readonly busy: boolean;
  /** Who holds the seat: a teammate's title, or the worktree a dispatched worker sits in. */
  readonly holder: string | null;
  /** The job in hand, as project and worktree or branch. */
  readonly job: string | null;
  readonly note: string | null;
  readonly children: readonly TeamChild[];
}

export interface TeamChart {
  /** False when no seats have been collected at all. */
  readonly collected: boolean;
  readonly seats: readonly TeamSeat[];
  /** Parents that hold no seat but still have teammates under them. */
  readonly extraParents: ReadonlyArray<{
    readonly parent: TeamChild;
    readonly children: readonly TeamChild[];
  }>;
  /** True when a parent or child link could not be collected, so the page says so. */
  readonly parentChildMissing: boolean;
}

type Agent = FactoryStatus["agents"][number];

const childOf = (agent: Agent): TeamChild => ({
  key: agent.key,
  title: agent.title,
  crew: agent.crew,
  model: agent.model ?? null,
  state: agent.state,
});

const jobOf = (place: { project: string | null; worktree: string | null }, branch?: string) => {
  const parts = [place.project, place.worktree ?? branch].filter(
    (part): part is string => part !== null && part !== "",
  );
  return parts.length === 0 ? null : parts.join(" / ");
};

/**
 * Joins the collected seats to the agents and workers that hold them, and nests teammates and
 * subagents under their parent. A link that was not collected is reported, never guessed.
 */
export const buildTeamChart = (status: FactoryStatus): TeamChart => {
  const seats = status.seats;
  if (seats === undefined) {
    return { collected: false, seats: [], extraParents: [], parentChildMissing: false };
  }

  const agentsByKey = new Map(status.agents.map((agent) => [agent.key, agent]));
  const workersByKey = new Map(status.workers.map((worker) => [worker.key, worker]));
  const seatAgentKeys = new Set(
    seats.map((seat) => seat.agentKey).filter((key): key is string => key !== null),
  );

  const childrenOf = (key: string) =>
    status.agents
      .filter((agent) => agent.parentKey === key && !seatAgentKeys.has(agent.key))
      .map(childOf);

  const teamSeats = seats.map((seat): TeamSeat => {
    const agent = seat.agentKey === null ? undefined : agentsByKey.get(seat.agentKey);
    const worker = seat.workerKey === null ? undefined : workersByKey.get(seat.workerKey);
    const busy = seat.agentKey !== null || seat.workerKey !== null;
    const holder = agent?.title ?? null;
    const job = agent ? jobOf(agent) : worker ? jobOf(worker, worker.branch) : null;
    const note = agent?.lastAssistantMessage ?? worker?.lastMessage ?? null;
    return {
      id: seat.id,
      name: seat.name,
      crew: seat.crew,
      model: seat.model,
      busy,
      holder,
      job,
      note,
      children: agent === undefined ? [] : childrenOf(agent.key),
    };
  });

  // A parent that holds no seat still shows its teammates, so none is dropped.
  const nestedKeys = new Set(teamSeats.flatMap((seat) => seat.children.map((child) => child.key)));
  const extraParents = status.agents
    .filter(
      (agent) =>
        !seatAgentKeys.has(agent.key) &&
        !nestedKeys.has(agent.key) &&
        status.agents.some((other) => other.parentKey === agent.key),
    )
    .map((agent) => ({ parent: childOf(agent), children: childrenOf(agent.key) }));

  const parentChildMissing =
    !status.sources.agents.ok ||
    status.agents.some(
      (agent) => agent.parentKey !== undefined && !agentsByKey.has(agent.parentKey),
    );

  return { collected: true, seats: teamSeats, extraParents, parentChildMissing };
};
