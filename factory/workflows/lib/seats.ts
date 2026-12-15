// Plain Node code with no T3 or Effect import, like the other workflow lib files, so the web
// contract test can run it. Derives who holds each team seat right now from the agents and workers
// the status document already collected. A seat nobody holds stays idle, never an error.

/** The parts of an agent row a seat is read from. Rows arrive already scrubbed by the collector. */
export interface SeatAgentRow {
  readonly key: string;
  readonly title: string;
  readonly crew: string | null;
  readonly model?: string;
  readonly state: string;
}

/** The parts of a worker row a seat is read from. `seat` is an explicit seat assignment if present. */
export interface SeatWorkerRow {
  readonly key: string;
  readonly seat?: string;
  readonly crew: string | null;
  readonly model: string | null;
  readonly stage: string;
}

/** The shape of `Seat` in `apps/web/src/factory/types.ts`. Null crew or model is "not collected". */
export type SeatRow = {
  readonly id: string;
  readonly name: string;
  readonly crew: string | null;
  readonly model: string | null;
  readonly agentKey: string | null;
  readonly workerKey: string | null;
};

interface SeatDef {
  readonly id: string;
  readonly name: string;
  /** The crew and model the seat is kept for, shown while it is idle. Null when not known. */
  readonly homeCrew: string | null;
  readonly homeModel: string | null;
}

// The fixed seats, in the order the org chart reads them. Seniors past 2 are added when they exist.
const BASE_SEATS: ReadonlyArray<SeatDef> = [
  { id: "cto", name: "CTO", homeCrew: "claude", homeModel: "Opus" },
  { id: "product-manager", name: "Product Manager", homeCrew: "claude", homeModel: "Sonnet" },
  { id: "foreman", name: "Foreman", homeCrew: "claude", homeModel: "Sonnet" },
  { id: "security-risk", name: "Security and Risk", homeCrew: "claude", homeModel: "Opus" },
  { id: "design-lead", name: "Design lead", homeCrew: null, homeModel: null },
  { id: "qa", name: "QA", homeCrew: null, homeModel: null },
  { id: "reviewer-a", name: "Reviewer A", homeCrew: null, homeModel: null },
  { id: "reviewer-b", name: "Reviewer B", homeCrew: null, homeModel: null },
  { id: "integrator", name: "Integrator", homeCrew: null, homeModel: null },
  { id: "senior-1", name: "Senior 1", homeCrew: null, homeModel: null },
  { id: "senior-2", name: "Senior 2", homeCrew: null, homeModel: null },
  { id: "junior-1", name: "Junior 1", homeCrew: null, homeModel: null },
  { id: "junior-2", name: "Junior 2", homeCrew: null, homeModel: null },
  { id: "junior-3", name: "Junior 3", homeCrew: null, homeModel: null },
  { id: "junior-4", name: "Junior 4", homeCrew: null, homeModel: null },
  { id: "junior-5", name: "Junior 5", homeCrew: null, homeModel: null },
];

// A runaway list of numbered seats is cut here, so the chart stays a page, not a flood.
const MAX_SENIOR_NUMBER = 20;
const MAX_JUNIOR_NUMBER = 5;
const MAX_SEATS = 40;

const WORKER_ACTIVE_STAGES = ["queued", "building", "in-review", "needs-you"];
const agentActive = (state: string) => state !== "done";
const workerActive = (stage: string) => WORKER_ACTIVE_STAGES.includes(stage);

/**
 * The seat a worker or teammate is named for, read from the role before the first colon so the task
 * after it ("Senior 3: review the security model") never passes for a different seat. Null when the
 * name says nothing about a seat.
 */
export const seatIdFromTitle = (title: string): string | null => {
  const role = (title.split(":")[0] ?? "").trim().toLowerCase();
  if (role === "") return null;
  const senior = /^senior\s+(\d{1,2})\b/.exec(role);
  if (senior) return `senior-${Number(senior[1])}`;
  const junior = /^junior\s+(\d{1,2})\b/.exec(role);
  if (junior) return `junior-${Number(junior[1])}`;
  const reviewer = /^reviewer\s+([ab])\b/.exec(role);
  if (reviewer) return `reviewer-${reviewer[1]}`;
  if (/\bintegrator\b/.test(role)) return "integrator";
  if (/\bforeman\b/.test(role)) return "foreman";
  if (/\bcto\b/.test(role)) return "cto";
  if (/\bproduct[- ]?(?:owner|manager)\b/.test(role)) return "product-manager";
  if (/\bsecurity(?:[- ]risk)?\b/.test(role)) return "security-risk";
  if (/\bdesign(?:[- ]lead)?\b/.test(role)) return "design-lead";
  if (/\bqa(?:[- ]lead)?\b/.test(role)) return "qa";
  return null;
};

const seniorNumber = (id: string) => {
  const found = /^senior-(\d{1,2})$/.exec(id);
  return found ? Number(found[1]) : null;
};
const juniorNumber = (id: string) => {
  const found = /^junior-(\d{1,2})$/.exec(id);
  return found ? Number(found[1]) : null;
};

/** Whether a seat id is one the chart shows: a base seat, a bounded senior, or a junior 1 to 5. */
const seatAllowed = (id: string) => {
  const senior = seniorNumber(id);
  if (senior !== null) return senior >= 1 && senior <= MAX_SENIOR_NUMBER;
  const junior = juniorNumber(id);
  if (junior !== null) return junior >= 1 && junior <= MAX_JUNIOR_NUMBER;
  return BASE_SEATS.some((seat) => seat.id === id);
};

interface Holder {
  readonly crew: string | null;
  readonly model: string | null;
  readonly agentKey: string | null;
  readonly workerKey: string | null;
}

/**
 * Who holds each seat right now. Workers with an explicit seat and active teammates named for a seat
 * take it; every other seat is idle. Only active holders count, so a finished job frees its seat.
 */
export const deriveSeats = (
  agents: ReadonlyArray<SeatAgentRow>,
  workers: ReadonlyArray<SeatWorkerRow>,
): ReadonlyArray<SeatRow> => {
  const holders = new Map<string, Holder>();
  const claim = (id: string, holder: Holder) => {
    if (!seatAllowed(id) || holders.has(id)) return;
    holders.set(id, holder);
  };

  // An explicit seat assignment on a worker is the strongest signal, so it goes first.
  for (const worker of workers) {
    if (typeof worker.seat !== "string" || !workerActive(worker.stage)) continue;
    claim(worker.seat, {
      crew: worker.crew,
      model: worker.model,
      agentKey: null,
      workerKey: worker.key,
    });
  }
  for (const agent of agents) {
    const id = seatIdFromTitle(agent.title);
    if (id === null || !agentActive(agent.state)) continue;
    claim(id, {
      crew: agent.crew,
      model: agent.model ?? null,
      agentKey: agent.key,
      workerKey: null,
    });
  }

  // Seniors past the first two join the chart only while someone holds them, in number order.
  const extraSeniors = [...holders.keys()]
    .map(seniorNumber)
    .filter((n): n is number => n !== null && n > 2)
    .sort((a, b) => a - b)
    .map((n): SeatDef => ({
      id: `senior-${n}`,
      name: `Senior ${n}`,
      homeCrew: null,
      homeModel: null,
    }));
  const defs = [...BASE_SEATS, ...extraSeniors].slice(0, MAX_SEATS);

  return defs.map((seat) => {
    const holder = holders.get(seat.id);
    return {
      id: seat.id,
      name: seat.name,
      crew: holder ? (holder.crew ?? seat.homeCrew) : seat.homeCrew,
      model: holder ? (holder.model ?? seat.homeModel) : seat.homeModel,
      agentKey: holder?.agentKey ?? null,
      workerKey: holder?.workerKey ?? null,
    };
  });
};
