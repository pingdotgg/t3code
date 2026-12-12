import type {
  PluginAgentRole,
  PluginAgentRun,
  PluginAgentRunsSoFar,
  PluginAgentTally,
} from "@t3tools/contracts";

import type { DispatchLiveChild, DispatchLivePart } from "../sources/dispatchWaveSnapshot.ts";

export interface AgentSeat {
  readonly role: "driver" | "supervisor";
  readonly model: string | null;
  readonly incarnations: number;
  readonly open: boolean;
}

const SEAT_ENGINE = "claude";
const ROLE_ORDER: ReadonlyArray<PluginAgentRole> = [
  "driver",
  "supervisor",
  "executor",
  "reviewer",
  "fixer",
  "judge",
  "other",
];
const PART_ORDER = new Intl.Collator("en", { numeric: true });

const orNull = (value: string | null | undefined) =>
  value === undefined || value === null || value === "" ? null : value;

export const agentRole = (kind: string): PluginAgentRole => {
  switch (kind) {
    case "phase-executor":
      return "executor";
    case "review-thread":
    case "test-adversary":
      return "reviewer";
    case "fixer":
      return "fixer";
    case "classifier":
    case "consult":
      return "judge";
    default:
      return kind.includes("judge") ? "judge" : "other";
  }
};

/** The shape of the live registry's `costByChild` keys; dp keys the start time in Unix seconds. */
export const childRunKey = (child: DispatchLiveChild): string | null => {
  const started = Date.parse(child.started ?? "");
  return Number.isNaN(started)
    ? null
    : `${child.kind}:${child.id}|${child.attempt}|${Math.floor(started / 1000)}`;
};

const seatRun = (seat: AgentSeat): PluginAgentRun => ({
  engine: SEAT_ENGINE,
  model: orNull(seat.model),
  role: seat.role,
  part: null,
});

const bySeatOrder = (left: AgentSeat, right: AgentSeat) =>
  ROLE_ORDER.indexOf(left.role) - ROLE_ORDER.indexOf(right.role);

export const runningAgents = (input: {
  readonly parts: ReadonlyArray<DispatchLivePart>;
  readonly seats: ReadonlyArray<AgentSeat>;
}): ReadonlyArray<PluginAgentRun> => {
  const seats = input.seats.filter((seat) => seat.open).toSorted(bySeatOrder);
  const children = input.parts
    .flatMap((entry) =>
      entry.children
        .filter((child) => child.state === "running" && child.alive !== false)
        .map((child) => ({ part: entry.part, child })),
    )
    .toSorted(
      (left, right) =>
        PART_ORDER.compare(left.part, right.part) ||
        PART_ORDER.compare(left.child.id, right.child.id),
    );
  return [
    ...seats.map(seatRun),
    ...children.map(({ part, child }) => ({
      engine: orNull(child.engine),
      model: orNull(child.model),
      role: agentRole(child.kind),
      part,
    })),
  ];
};

interface TallyBuilder {
  readonly engine: string | null;
  readonly model: string | null;
  runs: number;
  readonly roles: Map<PluginAgentRole, number>;
}

const isNotRecorded = (tally: { engine: string | null; model: string | null }) =>
  tally.engine === null && tally.model === null;

const compareText = (left: string | null, right: string | null) => {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
};

const compareTallies = (left: PluginAgentTally, right: PluginAgentTally) =>
  Number(isNotRecorded(left)) - Number(isNotRecorded(right)) ||
  right.runs - left.runs ||
  compareText(left.model, right.model) ||
  compareText(left.engine, right.engine);

export const agentRunsSoFar = (input: {
  readonly parts: ReadonlyArray<DispatchLivePart>;
  readonly costKeys: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly seats: ReadonlyArray<AgentSeat>;
  readonly complete: boolean;
}): PluginAgentRunsSoFar => {
  const tallies = new Map<string, TallyBuilder>();
  const add = (
    engine: string | null,
    model: string | null,
    role: PluginAgentRole,
    runs: number,
  ) => {
    if (runs <= 0) return;
    const id = JSON.stringify([engine, model]);
    const tally = tallies.get(id) ?? { engine, model, runs: 0, roles: new Map() };
    tally.runs += runs;
    tally.roles.set(role, (tally.roles.get(role) ?? 0) + runs);
    tallies.set(id, tally);
  };

  const seen = new Set<string>();
  for (const entry of input.parts) {
    for (const child of entry.children) {
      const key = childRunKey(child) ?? `${entry.runId}:${child.id}:${child.attempt}`;
      const identity = `${entry.part}\u0000${key}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      add(orNull(child.engine), orNull(child.model), agentRole(child.kind), 1);
    }
  }
  for (const [part, keys] of input.costKeys) {
    for (const key of keys) {
      const identity = `${part}\u0000${key}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const colon = key.indexOf(":");
      add(null, null, agentRole(colon === -1 ? key : key.slice(0, colon)), 1);
    }
  }
  for (const seat of input.seats) {
    const incarnations = Math.max(0, Math.trunc(seat.incarnations));
    const model = orNull(seat.model);
    if (model === null) {
      add(null, null, seat.role, incarnations);
    } else {
      add(SEAT_ENGINE, model, seat.role, Math.min(1, incarnations));
      add(null, null, seat.role, incarnations - 1);
    }
  }

  const byModel = [...tallies.values()]
    .map((tally): PluginAgentTally => ({
      engine: tally.engine,
      model: tally.model,
      runs: tally.runs,
      roles: [...tally.roles]
        .map(([role, runs]) => ({ role, runs }))
        .toSorted(
          (left, right) =>
            right.runs - left.runs ||
            ROLE_ORDER.indexOf(left.role) - ROLE_ORDER.indexOf(right.role),
        ),
    }))
    .toSorted(compareTallies);
  return {
    runs: byModel.reduce((sum, tally) => sum + tally.runs, 0),
    byModel,
    complete: input.complete,
  };
};
