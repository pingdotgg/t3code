import {
  PLUGIN_BOARD_DEFAULT_COLUMN,
  PLUGIN_BOARD_LANES,
  type EnvironmentId,
  type PluginAgentRun,
  type PluginBoardCard,
  type PluginBoardColumn,
  type PluginBoardLane,
  type PluginClosedInitiative,
  type PluginInitiativeOutcome,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type PluginRunPairState,
  type PluginSpendState,
  type ThreadId,
} from "@t3tools/contracts";

import type { BoardEnvironmentLive } from "../liveAtoms";

export type BoardSectionId = "now" | "next" | "later" | "parked" | "quiet" | "done" | "dropped";

export interface BoardEnvironmentInput extends Pick<
  BoardEnvironmentLive,
  "environmentId" | "state" | "memberActivity"
> {
  readonly label: string;
  readonly online: boolean;
}

export interface BoardLaneCard {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly online: boolean;
  readonly slug: string;
  readonly title: string;
  readonly lane: PluginBoardLane;
  readonly index: number;
  readonly orchestratorThreadId: ThreadId | null;
  readonly merged: number;
  readonly total: number;
  readonly activityAt: number | null;
  readonly movedItselfFrom: PluginBoardLane | null;
  readonly closedAt: number | null;
  readonly outcome: PluginInitiativeOutcome | null;
  readonly run: PluginRun | null;
  readonly waitingDecisions: number;
  readonly initiativeSpendUsd: number | null;
  readonly agentsRunning: ReadonlyArray<PluginAgentRun>;
  readonly checkout: string | null;
  readonly repoRoots: ReadonlyArray<string>;
  readonly partsFailing?: number;
  readonly initiativeSpendState?: PluginSpendState;
}

export interface BoardCard {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly title: string;
  readonly section: BoardSectionId;
  readonly column: PluginBoardColumn | null;
  readonly activityAt: string | null;
  readonly partsMerged: number;
  readonly partsTotal: number;
  readonly partsFailing: number;
  readonly waitingDecisions: number;
  readonly running: number;
  readonly pairState: PluginRunPairState | null;
  readonly pairFlags: ReadonlyArray<string>;
  readonly checkout: string | null;
  readonly repoRoots: ReadonlyArray<string>;
  readonly closed: PluginClosedInitiative | null;
  readonly interactive: boolean;
}

export interface BoardFilters {
  readonly environmentId: EnvironmentId | null;
  readonly projectRoot: string | null;
}

function parseMs(iso: string | null | undefined): number | null {
  const parsed = iso == null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

// Same rule as the dispatch attention read; a server from before `waitsOnPerson` sent only its inputs.
const decisionWaits = (decision: PluginLiveDecision) =>
  decision.waitsOnPerson ?? (decision.needsPerson || decision.applyAfter === null);

export function initiativeActivityAt(
  initiative: PluginLiveInitiative,
  memberActivity: ReadonlyMap<ThreadId, string | null>,
): string | null {
  const candidates: Array<string | null | undefined> = [
    initiative.lastLedgerEventAt,
    initiative.lastDecisionActivityAt,
  ];
  if (initiative.orchestratorThreadId !== null) {
    candidates.push(memberActivity.get(initiative.orchestratorThreadId));
  }
  for (const part of initiative.parts) {
    for (const threadId of part.threadIds) candidates.push(memberActivity.get(threadId));
  }

  let newest: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const ms = parseMs(candidate);
    if (candidate != null && ms !== null && ms > newestMs) {
      newest = candidate;
      newestMs = ms;
    }
  }
  return newest;
}

export function suggestedOutcome(
  card:
    | Pick<BoardCard, "partsMerged" | "partsTotal" | "section">
    | Pick<BoardLaneCard, "merged" | "total">,
): PluginInitiativeOutcome | null {
  if ("merged" in card) {
    return card.total > 0 && card.merged === card.total ? "unverified" : null;
  }
  if (card.partsTotal > 0 && card.partsMerged === card.partsTotal) return "unverified";
  if (card.section !== "quiet") return null;
  return card.partsMerged === 0 ? "dropped" : "unverified";
}

const trimTrailingSeparators = (path: string) => path.replace(/[\\/]+$/, "");

export function matchesProjectRoot(repoRoots: ReadonlyArray<string>, projectRoot: string): boolean {
  if (projectRoot === "") return false;
  const project = trimTrailingSeparators(projectRoot);
  return repoRoots.some((root) => {
    const candidate = trimTrailingSeparators(root);
    return (
      candidate === project ||
      candidate.startsWith(`${project}/`) ||
      candidate.startsWith(`${project}\\`)
    );
  });
}

function liveCardDetails(state: PluginLiveState) {
  const waiting = new Map<string, number>();
  for (const decision of state.decisions) {
    if (decision.initiative === null || !decisionWaits(decision)) continue;
    waiting.set(decision.initiative, (waiting.get(decision.initiative) ?? 0) + 1);
  }
  return {
    waiting,
    runs: new Map(state.runs?.map((run) => [run.slug, run])),
  };
}

// One shared empty list keeps cards without agents equal from one snapshot to the next.
const NO_AGENTS: ReadonlyArray<PluginAgentRun> = [];

function laneCard(
  environment: BoardEnvironmentInput,
  placement: Pick<
    PluginBoardCard,
    "slug" | "lane" | "index" | "movedItselfFrom" | "closedAt" | "outcome"
  >,
  initiative: PluginLiveInitiative | undefined,
  closed: PluginClosedInitiative | undefined,
  details: ReturnType<typeof liveCardDetails>,
): BoardLaneCard {
  const { slug, lane, index, movedItselfFrom } = placement;
  const closedAt = parseMs(placement.closedAt);
  return {
    environmentId: environment.environmentId,
    environmentLabel: environment.label,
    online: environment.online,
    slug,
    title:
      (lane === "done" ? closed?.title : undefined) ?? initiative?.title ?? closed?.title ?? slug,
    lane,
    index,
    movedItselfFrom,
    orchestratorThreadId: initiative?.orchestratorThreadId ?? null,
    merged: initiative?.parts.filter(({ status }) => status === "merged").length ?? 0,
    total: initiative?.parts.length ?? 0,
    partsFailing: initiative?.parts.filter(({ status }) => status === "gate-fail").length ?? 0,
    activityAt:
      initiative === undefined
        ? closedAt
        : parseMs(initiativeActivityAt(initiative, environment.memberActivity)),
    closedAt,
    outcome: placement.outcome,
    run: details.runs.get(slug) ?? null,
    waitingDecisions: details.waiting.get(slug) ?? 0,
    initiativeSpendUsd: initiative?.spend.usd ?? null,
    agentsRunning:
      initiative?.closed === false ? (initiative.agents?.running ?? NO_AGENTS) : NO_AGENTS,
    initiativeSpendState: initiative?.spend.state ?? "unknown",
    checkout: initiative?.checkout ?? null,
    repoRoots: initiative?.repoRoots ?? closed?.repoRoots ?? [],
  };
}

export function buildBoardLanes(
  environments: ReadonlyArray<BoardEnvironmentInput>,
  filters: BoardFilters,
): Record<PluginBoardLane, ReadonlyArray<BoardLaneCard>> {
  const lanes: Record<PluginBoardLane, BoardLaneCard[]> = {
    parked: [],
    later: [],
    next: [],
    now: [],
    done: [],
  };
  for (const environment of environments) {
    const { state } = environment;
    if (state?.board?.cards === undefined) continue;
    if (filters.environmentId !== null && environment.environmentId !== filters.environmentId) {
      continue;
    }

    const liveBySlug = new Map(
      state.initiatives.map((initiative) => [initiative.slug, initiative]),
    );
    const closedBySlug = new Map(state.closedInitiatives?.map((closed) => [closed.slug, closed]));
    const details = liveCardDetails(state);
    for (const placement of state.board.cards) {
      const initiative = liveBySlug.get(placement.slug);
      const closed = closedBySlug.get(placement.slug);
      if (initiative === undefined && closed === undefined) continue;
      const card = laneCard(environment, placement, initiative, closed, details);
      if (filters.projectRoot === null || matchesProjectRoot(card.repoRoots, filters.projectRoot)) {
        lanes[card.lane].push(card);
      }
    }
  }

  // Stable sort preserves input environment order when local indexes tie.
  for (const lane of PLUGIN_BOARD_LANES) lanes[lane].sort((a, b) => a.index - b.index);
  return lanes;
}

export function offBoardInitiatives(
  environments: ReadonlyArray<BoardEnvironmentInput>,
): ReadonlyArray<BoardLaneCard> {
  const cards: BoardLaneCard[] = [];
  for (const environment of environments) {
    const { state } = environment;
    if (state?.board?.cards === undefined) continue;

    const onBoard = new Set(state.board.cards.map(({ slug }) => slug));
    const details = liveCardDetails(state);
    for (const initiative of state.initiatives) {
      // A reopened initiative can keep its closed record, so only the live row says it is open.
      if (initiative.closed || onBoard.has(initiative.slug)) continue;
      cards.push(
        laneCard(
          environment,
          {
            slug: initiative.slug,
            lane: PLUGIN_BOARD_DEFAULT_COLUMN,
            index: 0,
            movedItselfFrom: null,
            closedAt: null,
            outcome: null,
          },
          initiative,
          undefined,
          details,
        ),
      );
    }
  }
  return cards.sort((a, b) => (b.activityAt ?? -Infinity) - (a.activityAt ?? -Infinity));
}

// The cleanup table consumes this older card shape.
function asBoardCards(
  environments: ReadonlyArray<BoardEnvironmentInput>,
  laneCards: ReadonlyArray<BoardLaneCard>,
): ReadonlyArray<BoardCard> {
  const liveByEnvironment = new Map(
    environments.map(({ environmentId, state }) => [
      environmentId,
      {
        initiatives: new Map(state?.initiatives.map((initiative) => [initiative.slug, initiative])),
        closed: new Map(state?.closedInitiatives?.map((closed) => [closed.slug, closed])),
      },
    ]),
  );
  return laneCards.map((card) => {
    const { lane } = card;
    const live = liveByEnvironment.get(card.environmentId);
    const closed =
      lane !== "done" || card.outcome === null
        ? null
        : {
            slug: card.slug,
            title: card.title,
            outcome: card.outcome,
            closedAt: card.closedAt === null ? null : new Date(card.closedAt).toISOString(),
            note: live?.closed.get(card.slug)?.note ?? null,
            repoRoots: card.repoRoots,
          };
    return {
      key: `${card.environmentId}:${card.slug}`,
      environmentId: card.environmentId,
      slug: card.slug,
      title: card.title,
      section: lane,
      column: lane === "done" ? null : lane,
      activityAt: card.activityAt === null ? null : new Date(card.activityAt).toISOString(),
      partsMerged: card.merged,
      partsTotal: card.total,
      partsFailing: card.partsFailing ?? 0,
      waitingDecisions: card.waitingDecisions,
      running: live?.initiatives.get(card.slug)?.running ?? 0,
      pairState: card.run?.state ?? null,
      pairFlags: card.run?.flags.map(({ raw }) => raw) ?? [],
      checkout: card.checkout,
      repoRoots: card.repoRoots,
      closed,
      interactive: card.online,
    };
  });
}

export function buildBoardCards(
  environments: ReadonlyArray<BoardEnvironmentInput>,
  filters: BoardFilters,
  _nowMs: number,
): ReadonlyArray<BoardCard> {
  const lanes = buildBoardLanes(environments, filters);
  return asBoardCards(
    environments,
    PLUGIN_BOARD_LANES.flatMap((lane) => lanes[lane]),
  );
}

/** Reviewing covers every open initiative, whether or not it was put on the board. */
export function buildReviewCards(
  environments: ReadonlyArray<BoardEnvironmentInput>,
  nowMs: number,
): ReadonlyArray<BoardCard> {
  return [
    ...buildBoardCards(environments, { environmentId: null, projectRoot: null }, nowMs),
    ...asBoardCards(environments, offBoardInitiatives(environments)),
  ];
}
