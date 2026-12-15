// Plain data and pure functions. No Node/T3/Effect imports so the web panel and workflow can import it.

export type JobKind =
  | "spine"
  | "security"
  | "feature-backend"
  | "small"
  | "ui"
  | "bakeoff"
  | "review"
  | "merge"
  | "unknown";

export interface RoutingRule {
  readonly kind: JobKind;
  readonly label: string;
  readonly builders: ReadonlyArray<string>;
  readonly reviewerFamily: string;
}

export interface Round {
  readonly number: number;
  readonly kind: "build" | "fix" | "rescue";
  readonly crew: string;
  readonly model: string | null;
  readonly outcome: string | null;
}

export interface WorkerLike {
  readonly key: string;
  readonly crew?: string | null;
  readonly model?: string | null;
  readonly project?: string | null;
  readonly worktree?: string | null;
  readonly branch?: string;
  readonly runKey?: string;
  readonly startedAt?: number;
  readonly stage?: string;
  readonly routing?: { readonly reason: string; readonly capacityAtStart: string };
  readonly rounds?: ReadonlyArray<Round>;
}

export interface CrewLike {
  readonly name: string;
  readonly state:
    | "live"
    | "capped"
    | "needs-sign-in"
    | "needs-top-up"
    | "not-installed"
    | "off-team"
    | "error";
  readonly checkedAt: number;
}

/**
 * The foreman routing table in plain words. Builder order is "first live choice, then fallback".
 * Kept as a fixed constant (not read from a file) so the panel can explain a route offline.
 */
export const ROUTING_TABLE: ReadonlyArray<RoutingRule> = [
  {
    kind: "spine",
    label: "Spine or core job",
    builders: ["Grok high", "Claude"],
    reviewerFamily: "Codex or Copilot",
  },
  {
    kind: "security",
    label: "Security, PHI, keys, vault, e-sign, payments",
    builders: ["Claude Agent Team", "Grok"],
    reviewerFamily: "Codex or Copilot, plus SECURITY: PASS",
  },
  {
    kind: "feature-backend",
    label: "Feature backend",
    builders: ["Grok medium", "Copilot", "OpenCode (gpt-6-luna)", "Antigravity pool", "Claude"],
    reviewerFamily: "Reviewer A or B (other family)",
  },
  {
    kind: "small",
    label: "Small tickets, tests, mocks, docs",
    builders: ["OpenCode or the free lane", "Copilot", "Grok low"],
    reviewerFamily: "Reviewer A or B (other family)",
  },
  {
    kind: "ui",
    label: "UI and restyle",
    builders: ["Grok medium", "Copilot", "OpenCode", "Claude"],
    reviewerFamily: "Reviewer A or B, plus DESIGN: PASS",
  },
  {
    kind: "bakeoff",
    label: "Bake-off builds",
    builders: ["Split across families on purpose, fast or mid tiers"],
    reviewerFamily: "Neutral judge, per the bake-off format",
  },
  {
    kind: "review",
    label: "Read-only reviews",
    builders: ["Rotate Codex, Copilot, OpenCode, the free lane, Grok low"],
    reviewerFamily: "n/a",
  },
  {
    kind: "merge",
    label: "Merge worker",
    builders: ["One Claude (Sonnet)"],
    reviewerFamily: "n/a",
  },
];

const RULES: ReadonlyArray<readonly [JobKind, ReadonlyArray<RegExp>]> = [
  ["merge", [/\bmerge\b/, /\bintegrat/, /\brebase\b/, /\bconflict\b/]],
  [
    "security",
    [/\bsecurity\b/, /\bphi\b/, /\bvault\b/, /\be-?sign\b/, /\bpayment\b/, /\bkey\b/, /\bauth\b/],
  ],
  ["review", [/\breview\b/, /\baudit\b/, /\bverdict\b/]],
  ["bakeoff", [/\bbake[\s-]?off\b/, /\bblind pick\b/]],
  ["spine", [/\bspine\b/, /\bcore job\b/, /\bfoundation\b/, /\bscaffold\b/]],
  [
    "ui",
    [
      /\bui\b/,
      /\brestyle\b/,
      /\bpanel\b/,
      /\bscreen\b/,
      /\bpage\b/,
      /\bdesign\b/,
      /\blayout\b/,
      /\bcss\b/,
      /\bstyle\b/,
      /\brouting\b/,
    ],
  ],
  [
    "small",
    [/\btest\b/, /\bmock\b/, /\bdoc\b/, /\bfixture\b/, /\brename\b/, /\bcopy\b/, /\breadme\b/],
  ],
  [
    "feature-backend",
    [
      /\bbackend\b/,
      /\bapi\b/,
      /\bserver\b/,
      /\brpc\b/,
      /\bworkflow\b/,
      /\bdata\b/,
      /\broute\b/,
      /\bendpoint\b/,
    ],
  ],
];

/** Classifies a job into a routing kind from its display name. */
export const classifyJobKind = (name: string): JobKind => {
  const text = name.toLowerCase();
  for (const [kind, patterns] of RULES) {
    if (patterns.some((pattern) => pattern.test(text))) return kind;
  }
  return "unknown";
};

export const ruleForKind = (kind: JobKind): RoutingRule | undefined =>
  ROUTING_TABLE.find((rule) => rule.kind === kind);

/** A plain-words routing line for a job kind, or null when the kind is unknown. */
export const routingReason = (kind: JobKind): string | null => {
  const rule = ruleForKind(kind);
  if (!rule) return null;
  return `${rule.label}: ${rule.builders.join(", then ")}. Reviewer: ${rule.reviewerFamily}.`;
};

export interface RoutingChain {
  readonly worker: WorkerLike;
  readonly name: string;
  readonly kind: JobKind;
  readonly reason: string | null;
  readonly capacityAtStart: string | null;
  readonly rounds: ReadonlyArray<Round>;
}

const nameOf = (worker: WorkerLike): string =>
  worker.branch ?? worker.worktree ?? worker.project ?? worker.key;

const isRescue = (rounds: ReadonlyArray<Round>, round: Round): boolean => {
  const first = rounds[0];
  if (!first) return false;
  return round.number > 1 && round.crew !== first.crew;
};

const normalizeRound = (rounds: ReadonlyArray<Round>, round: Round): Round => {
  if (round.kind === "rescue" || !isRescue(rounds, round)) return round;
  return { ...round, kind: "rescue" };
};

/**
 * Groups follow-up dispatches of one task as rounds and marks a different agent on the same task as
 * a rescue. When the worker already carries rounds, they are kept (and rescue kind is inferred).
 */
export const roundsForWorker = (
  worker: WorkerLike,
  allWorkers: ReadonlyArray<WorkerLike>,
): ReadonlyArray<Round> => {
  if (worker.rounds && worker.rounds.length > 0) {
    return worker.rounds.map((round: Round) => normalizeRound(worker.rounds ?? [], round));
  }
  const task = worker.runKey;
  if (!task) return [];
  const related = allWorkers.filter((row) => row.runKey === task);
  if (related.length <= 1) return [];
  const ordered = [...related].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return ordered.map((row, index) => {
    const number = index + 1;
    const prior = ordered[index - 1];
    const kind: Round["kind"] =
      number === 1 ? "build" : prior && prior.crew !== row.crew ? "rescue" : "fix";
    return {
      number,
      kind,
      crew: row.crew ?? "unknown",
      model: row.model ?? null,
      outcome: row.stage === "failed" ? "failed" : row.stage === "done" ? "done" : null,
    };
  });
};

export const formatRound = (round: Round): string => {
  const who = round.model ? `${round.crew} (${round.model})` : round.crew;
  const outcome = round.outcome ? `: ${round.outcome}` : "";
  if (round.kind === "rescue") return `Round ${round.number}, rescued by ${who}${outcome}`;
  if (round.kind === "fix") return `Round ${round.number}, fix by ${who}${outcome}`;
  return `Round ${round.number}, build by ${who}${outcome}`;
};

const stateWord = (state: CrewLike["state"]): string => {
  switch (state) {
    case "live":
      return "live";
    case "capped":
      return "capped";
    case "needs-sign-in":
      return "needs sign-in";
    case "needs-top-up":
      return "needs top-up";
    case "not-installed":
      return "not installed";
    case "off-team":
      return "off team";
    case "error":
      return "error";
  }
};

/** Capacity line from probe summary in status.crews: when last checked and who was live or capped. */
export const capacityCheckLine = (crews: ReadonlyArray<CrewLike>): string | null => {
  if (crews.length === 0) return null;
  const checkedAt = crews.reduce((max, crew) => Math.max(max, crew.checkedAt), 0);
  const live = crews.filter((crew) => crew.state === "live").map((crew) => crew.name);
  const capped = crews
    .filter((crew) => crew.state === "capped" || crew.state === "needs-top-up")
    .map((crew) => crew.name);
  const parts: string[] = [];
  if (live.length > 0) parts.push(`Live: ${live.join(", ")}`);
  if (capped.length > 0) parts.push(`Capped: ${capped.join(", ")}`);
  if (parts.length === 0) {
    parts.push(
      `No live crews: ${crews.map((crew) => `${crew.name} ${stateWord(crew.state)}`).join(", ")}`,
    );
  }
  const formatUtc = (ms: number): string => {
    const total = Math.floor(ms / 1000);
    const sec = ((total % 60) + 60) % 60;
    const min = Math.floor(total / 60) % 60;
    const hr = Math.floor(total / 3600) % 24;
    let days = Math.floor(total / 86400);
    days += 719468;
    const era = Math.floor((days >= 0 ? days : days - 146096) / 146097);
    const doe = days - era * 146097;
    const yoe = Math.floor(
      (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
    );
    let year = yoe + era * 400;
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const month = mp < 10 ? mp + 3 : mp - 9;
    year += month <= 2 ? 1 : 0;
    const pad = (n: number, w = 2) => String(n).padStart(w, "0");
    return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hr)}:${pad(min)}:${pad(sec)}Z`;
  };
  const when = checkedAt > 0 ? formatUtc(checkedAt) : null;
  const prefix = when ? `Capacity checked ${when}` : "Capacity checked";
  return `${prefix}. ${parts.join(". ")}.`;
};

/** Builds the routing view model for each worker. */
export const buildRoutingChains = <W extends WorkerLike>(status: {
  readonly crews: ReadonlyArray<CrewLike>;
  readonly workers: ReadonlyArray<W>;
}): ReadonlyArray<RoutingChain & { readonly worker: W }> => {
  const capacity = capacityCheckLine(status.crews);
  return status.workers.map((worker) => {
    const name = nameOf(worker);
    const kind = classifyJobKind(name);
    const reason = worker.routing?.reason ?? routingReason(kind);
    const capacityAtStart = worker.routing?.capacityAtStart ?? capacity;
    const rounds = roundsForWorker(worker, status.workers);
    return { worker, name, kind, reason, capacityAtStart, rounds };
  });
};
