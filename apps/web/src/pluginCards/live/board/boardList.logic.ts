import {
  PLUGIN_BOARD_DEFAULT_COLUMN,
  type EnvironmentId,
  type PluginBoardColumn,
  type PluginClosedInitiative,
  type PluginInitiativeOutcome,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRunPairState,
  type ThreadId,
} from "@t3tools/contracts";

export type BoardSectionId = "now" | "next" | "later" | "parked" | "quiet" | "done" | "dropped";

export interface BoardEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly online: boolean;
  readonly state: PluginLiveState | null;
  readonly memberActivity: ReadonlyMap<ThreadId, string | null>;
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

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CLOSED_WINDOW_DAYS = 7;

const SECTION_ORDER: ReadonlyArray<BoardSectionId> = [
  "now",
  "next",
  "later",
  "parked",
  "quiet",
  "done",
  "dropped",
];

function parseMs(iso: string | null | undefined): number {
  return iso === null || iso === undefined ? Number.NaN : Date.parse(iso);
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
    if (candidate !== null && candidate !== undefined && ms > newestMs) {
      newest = candidate;
      newestMs = ms;
    }
  }
  return newest;
}

export function isQuiet(input: {
  readonly activityAt: string | null;
  readonly waitingDecisions: number;
  readonly running: number;
  readonly quietAfterDays: number | null;
  readonly evaluatedAtMs: number;
}): boolean {
  const { quietAfterDays, waitingDecisions, running, evaluatedAtMs } = input;
  if (quietAfterDays === null || waitingDecisions > 0 || running > 0) return false;
  const activityMs = parseMs(input.activityAt);
  // An unknown time on either side must never read as old.
  if (!Number.isFinite(activityMs) || !Number.isFinite(evaluatedAtMs)) return false;
  return evaluatedAtMs - activityMs > quietAfterDays * DAY_MS;
}

export function suggestedOutcome(card: BoardCard): PluginInitiativeOutcome | null {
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

function compareCards(a: BoardCard, b: BoardCard): number {
  const bySection = SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section);
  if (bySection !== 0) return bySection;
  if (a.waitingDecisions !== b.waitingDecisions) return b.waitingDecisions - a.waitingDecisions;
  const aMs = parseMs(a.activityAt);
  const bMs = parseMs(b.activityAt);
  const aKnown = Number.isFinite(aMs);
  const bKnown = Number.isFinite(bMs);
  if (aKnown !== bKnown) return aKnown ? -1 : 1;
  if (aKnown && bKnown && aMs !== bMs) return bMs - aMs;
  return a.title.localeCompare(b.title) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

const cardKey = (environmentId: EnvironmentId, slug: string) => `${environmentId}:${slug}`;

function openCards(
  environment: BoardEnvironmentInput,
  state: PluginLiveState,
  evaluatedAtMs: number,
  quietAfterDays: number | null,
): ReadonlyArray<BoardCard> {
  const placements = new Map<string, PluginBoardColumn>();
  for (const placement of state.board?.placements ?? []) {
    placements.set(placement.slug, placement.column);
  }
  const waiting = new Map<string, number>();
  for (const decision of state.decisions) {
    if (decision.initiative === null || !decisionWaits(decision)) continue;
    waiting.set(decision.initiative, (waiting.get(decision.initiative) ?? 0) + 1);
  }

  const cards: BoardCard[] = [];
  for (const initiative of state.initiatives) {
    if (initiative.closed) continue;
    const waitingDecisions = waiting.get(initiative.slug) ?? 0;
    const activityAt = initiativeActivityAt(initiative, environment.memberActivity);
    const column = placements.get(initiative.slug) ?? PLUGIN_BOARD_DEFAULT_COLUMN;
    const quiet = isQuiet({
      activityAt,
      waitingDecisions,
      running: initiative.running,
      quietAfterDays,
      evaluatedAtMs,
    });
    const run = state.runs?.find(({ slug }) => slug === initiative.slug);
    cards.push({
      key: cardKey(environment.environmentId, initiative.slug),
      environmentId: environment.environmentId,
      slug: initiative.slug,
      title: initiative.title ?? initiative.slug,
      section: quiet ? "quiet" : column,
      column,
      activityAt,
      partsMerged: initiative.parts.filter(({ status }) => status === "merged").length,
      partsTotal: initiative.parts.length,
      partsFailing: initiative.parts.filter(({ status }) => status === "gate-fail").length,
      waitingDecisions,
      running: initiative.running,
      pairState: run?.state ?? null,
      pairFlags: run?.flags.map(({ raw }) => raw) ?? [],
      checkout: initiative.checkout ?? null,
      repoRoots: initiative.repoRoots ?? [],
      closed: null,
      interactive: environment.online,
    });
  }
  return cards;
}

function closedCards(
  environment: BoardEnvironmentInput,
  state: PluginLiveState,
  openSlugs: ReadonlySet<string>,
  evaluatedAtMs: number,
  windowDays: number,
): ReadonlyArray<BoardCard> {
  const cards: BoardCard[] = [];
  for (const closed of state.closedInitiatives ?? []) {
    if (openSlugs.has(closed.slug)) continue;
    const closedAtMs = parseMs(closed.closedAt);
    if (!Number.isFinite(closedAtMs)) continue;
    if (evaluatedAtMs - closedAtMs > windowDays * DAY_MS) continue;
    cards.push({
      key: cardKey(environment.environmentId, closed.slug),
      environmentId: environment.environmentId,
      slug: closed.slug,
      title: closed.title ?? closed.slug,
      section: closed.outcome === "dropped" ? "dropped" : "done",
      column: null,
      activityAt: closed.closedAt,
      partsMerged: 0,
      partsTotal: 0,
      partsFailing: 0,
      waitingDecisions: 0,
      running: 0,
      pairState: null,
      pairFlags: [],
      checkout: null,
      repoRoots: closed.repoRoots,
      closed,
      interactive: environment.online,
    });
  }
  return cards;
}

export function buildBoardCards(
  environments: ReadonlyArray<BoardEnvironmentInput>,
  filters: BoardFilters,
  nowMs: number,
): ReadonlyArray<BoardCard> {
  const cards: BoardCard[] = [];
  for (const environment of environments) {
    const { state } = environment;
    if (state === null) continue;
    if (filters.environmentId !== null && environment.environmentId !== filters.environmentId) {
      continue;
    }

    const readIsCurrent = environment.online && !state.readFailure;
    // NaN when the last read time is missing, which keeps every quiet check false.
    const evaluatedAtMs = readIsCurrent ? nowMs : parseMs(state.readAt);
    const quietAfterDays = state.board?.quietAfterDays ?? null;
    const open = openCards(environment, state, evaluatedAtMs, quietAfterDays);
    const openSlugs = new Set(open.map(({ slug }) => slug));
    cards.push(
      ...open,
      ...closedCards(
        environment,
        state,
        openSlugs,
        Number.isFinite(evaluatedAtMs) ? evaluatedAtMs : nowMs,
        quietAfterDays ?? DEFAULT_CLOSED_WINDOW_DAYS,
      ),
    );
  }

  const { projectRoot } = filters;
  return cards
    .filter((card) => projectRoot === null || matchesProjectRoot(card.repoRoots, projectRoot))
    .toSorted(compareCards);
}
