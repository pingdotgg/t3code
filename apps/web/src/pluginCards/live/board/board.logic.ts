import {
  EnvironmentId,
  PluginCardError,
  type PluginBoardColumn,
  type PluginBoardEdit,
  type PluginBoardLane,
  type PluginBoardMoveInput,
  type PluginBoardState,
  type PluginInitiativeBoard,
  type PluginInitiativeCost,
  type PluginInitiativeDecision,
  type PluginInitiativeGate,
  type PluginInitiativeHeadline,
  type PluginInitiativeMergeRequest,
  type PluginInitiativePart,
  type PluginInitiativePhase,
  type PluginInitiativeWave,
  type PluginLiveState,
  type PluginRunPairState,
} from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import * as Schema from "effect/Schema";

import type { BoardSearch } from "../boardSearch";
import {
  matchesProjectRoot,
  suggestedOutcome,
  type BoardCard,
  type BoardEnvironmentInput,
  type BoardLaneCard,
  type BoardSectionId,
} from "./boardList.logic";
import type { CloseDialogTarget } from "./closeInitiative.logic";

export type BoardTarget =
  | { readonly kind: "initiative"; readonly environmentId: EnvironmentId; readonly slug: string }
  | { readonly kind: "disconnected"; readonly environmentId: EnvironmentId; readonly slug: string }
  | { readonly kind: "choose" }
  | { readonly kind: "list" };

export function boardTarget(
  search: BoardSearch,
  open: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly slug: string }>,
  connected: ReadonlyArray<EnvironmentId>,
): BoardTarget {
  const { slug } = search;
  if (!slug) return { kind: "list" };

  if (search.environmentId !== undefined) {
    const environmentId = EnvironmentId.make(search.environmentId);
    return {
      kind: connected.includes(environmentId) ? "initiative" : "disconnected",
      environmentId,
      slug,
    };
  }

  const matches = open.filter((initiative) => initiative.slug === slug);
  const [match] = matches;
  if (matches.length > 1) return { kind: "choose" };
  if (match) return { kind: "initiative", environmentId: match.environmentId, slug };

  const [environmentId] = connected;
  return connected.length === 1 && environmentId !== undefined
    ? { kind: "initiative", environmentId, slug }
    : { kind: "choose" };
}

export interface PhaseSummary {
  readonly done: number;
  readonly total: number;
  readonly current: { readonly index: number; readonly phase: PluginInitiativePhase } | null;
  readonly next: PluginInitiativePhase | null;
  readonly attempt: number | null;
}

export function phaseSummary(phases: ReadonlyArray<PluginInitiativePhase>): PhaseSummary {
  let done = 0;
  let lastDoneIndex = -1;
  let running: PhaseSummary["current"] = null;
  let failed: PhaseSummary["current"] = null;
  let attempt: number | null = null;

  for (const [index, phase] of phases.entries()) {
    if (phase.state === "done") {
      done += 1;
      lastDoneIndex = index;
    }
    if (running === null && phase.state === "running") running = { index: index + 1, phase };
    if (failed === null && phase.state === "failed") failed = { index: index + 1, phase };
    if (phase.attempt !== null && (attempt === null || phase.attempt > attempt)) {
      attempt = phase.attempt;
    }
  }

  const current = running ?? failed;
  const nextStart = current?.index ?? lastDoneIndex + 1;
  const next = phases.find(
    ({ state }, index) => index >= nextStart && (state === "pending" || state === "stale"),
  );
  return { done, total: phases.length, current, next: next ?? null, attempt };
}

/** The first failed phase, which stays reported when a later phase is the current one. */
export function failedPhase(phases: ReadonlyArray<PluginInitiativePhase>): PhaseSummary["current"] {
  const index = phases.findIndex(({ state }) => state === "failed");
  const phase = phases[index];
  return phase === undefined ? null : { index: index + 1, phase };
}

/** Drops a leading "Phase N" the name repeats, so the number reads once beside "Phase N of M". */
export function phaseNameWithoutNumber(name: string, index: number): string {
  return name.replace(
    new RegExp(`^phase\\s+${index}(?!\\d)[\\s\\-\\u2013\\u2014:.\\u00b7]*`, "i"),
    "",
  );
}

export function failedCheckCount(gate: PluginInitiativeGate | null): number {
  return gate?.checks.filter(({ state }) => state === "fail").length ?? 0;
}

function formatAmount(usd: number, state: PluginInitiativeCost["state"]): string {
  const amount = formatUsd(usd);
  if (state === "estimated") return `~${amount}`;
  if (state === "incomplete") return `${amount}+`;
  return amount;
}

export function formatCost({ usd, state }: PluginInitiativeCost): string | null {
  return usd === null || state === "unknown" || usd <= 0 ? null : formatAmount(usd, state);
}

export interface SpendView {
  readonly value: string | null;
  readonly ceiling: string | null;
  readonly fill: number | null;
  readonly tone: "error" | "warning" | null;
}

export function spendView(spend: PluginInitiativeBoard["spend"]): SpendView {
  const { state, ceilingUsd } = spend;
  const usd = state === "unknown" ? null : spend.usd;
  const value = usd === null ? null : formatAmount(usd, state);
  const ceiling = ceilingUsd === null ? null : formatUsd(ceilingUsd);
  if (usd === null || ceilingUsd === null || ceilingUsd <= 0) {
    return { value, ceiling, fill: null, tone: null };
  }

  const ratio = usd / ceilingUsd;
  return {
    value,
    ceiling,
    fill: Math.min(100, ratio * 100),
    tone: ratio >= 1 ? "error" : ratio >= 0.8 ? "warning" : null,
  };
}

export function settledFill({ settled, total }: PluginInitiativeBoard["parts"]): number | null {
  return total === 0 ? null : (settled / total) * 100;
}

export function mergeRequestLabel({ number, ref }: PluginInitiativeMergeRequest): string {
  return number === null ? ref : `!${number}`;
}

export function partTitle(board: PluginInitiativeBoard, partId: string): string {
  for (const { parts } of board.waves) {
    const part = parts.find(({ id }) => id === partId);
    if (part) return part.title || partId;
  }
  return partId;
}

export function previousWave(
  board: PluginInitiativeBoard,
  number: number,
): PluginInitiativeWave | null {
  return board.waves.find((wave) => wave.number === number - 1) ?? null;
}

export function runningParts(board: PluginInitiativeBoard): ReadonlyArray<PluginInitiativePart> {
  return board.waves.flatMap(({ parts }) =>
    parts.filter(({ status }) => status === "running" || status === "gating"),
  );
}

const SETTLED_STATUSES: ReadonlySet<string> = new Set(["gate-pass", "mr-open", "merged"]);
const WAITING_STATUSES: ReadonlySet<string> = new Set(["planned", "briefed", "specced", "queued"]);

/** The headline the server picks once no decision is open, in the server's priority order. */
export function headlineWithoutDecisions(board: PluginInitiativeBoard): PluginInitiativeHeadline {
  const parts = board.waves.flatMap(({ parts }) => parts);
  const failing = parts.find(
    ({ status, wave }) => status === "gate-fail" && wave <= board.currentWave,
  );
  if (failing) {
    return { kind: "failing", part: failing.id, failedChecks: failedCheckCount(failing.gate) };
  }
  const gating = parts.find(({ status }) => status === "gating");
  if (gating) return { kind: "gating", part: gating.id };
  const running = parts.find(({ status }) => status === "running");
  if (running) {
    const { done, total, current } = phaseSummary(running.phases);
    return {
      kind: "running",
      part: running.id,
      phase: total === 0 ? null : { index: current?.index ?? Math.min(done + 1, total), total },
      nextPart: parts.find(({ status }) => status === "queued")?.id ?? null,
    };
  }
  if (parts.length > 0 && parts.every(({ status }) => SETTLED_STATUSES.has(status))) {
    return { kind: "done" };
  }
  return {
    kind: "waiting",
    nextPart:
      parts.find(({ status, wave }) => wave >= board.currentWave && WAITING_STATUSES.has(status))
        ?.id ?? null,
  };
}

export function primaryOptionKey({ options, defaultKey }: PluginInitiativeDecision): string | null {
  return (
    options.find(({ recommended }) => recommended)?.key ??
    options.find(({ key }) => key === defaultKey)?.key ??
    null
  );
}

export function optionsPrimaryLast(
  decision: PluginInitiativeDecision,
): PluginInitiativeDecision["options"] {
  const primaryKey = primaryOptionKey(decision);
  return [
    ...decision.options.filter(({ key }) => key !== primaryKey),
    ...decision.options.filter(({ key }) => key === primaryKey),
  ];
}

export function minutesUntil(iso: string, now: string): number {
  const remaining = Date.parse(iso) - Date.parse(now);
  return remaining > 0 ? Math.ceil(remaining / 60_000) : 0;
}

export const BOARD_COLUMNS: ReadonlyArray<PluginBoardColumn> = ["now", "next", "later", "parked"];

type SectionDrop =
  | { readonly kind: "move"; readonly column: PluginBoardColumn }
  | { readonly kind: "close"; readonly closeKind: "done" | "dropped" };

export type BoardDropAction =
  | { kind: "none" }
  | { kind: "move"; edit: PluginBoardEdit }
  | { kind: "close"; holdInDone: true };

type LaneDropTarget = { lane: PluginBoardLane; index: number };
type BoardLanes = Record<PluginBoardLane, ReadonlyArray<BoardLaneCard>>;

export function boardDropAction(
  card: Pick<BoardCard, "column" | "closed">,
  section: BoardSectionId,
): SectionDrop | null;
export function boardDropAction(
  card: BoardLaneCard,
  target: LaneDropTarget,
  lanes: BoardLanes,
): BoardDropAction;
export function boardDropAction(
  card: BoardLaneCard | Pick<BoardCard, "column" | "closed">,
  target: LaneDropTarget | BoardSectionId,
  lanes?: BoardLanes,
): BoardDropAction | SectionDrop | null {
  if (typeof target === "string") {
    if ("lane" in card || card.closed !== null) return null;
    if (target === "done" || target === "dropped") return { kind: "close", closeKind: target };
    if (target === "quiet" || target === card.column) return null;
    return { kind: "move", column: target };
  }

  if (
    !("lane" in card) ||
    lanes === undefined ||
    !card.online ||
    card.lane === "done" ||
    !Number.isSafeInteger(target.index) ||
    target.index < 0
  ) {
    return { kind: "none" };
  }
  if (target.lane === "done") return { kind: "close", holdInDone: true };

  const belongsToEnvironment = (other: BoardLaneCard) => other.environmentId === card.environmentId;
  const targetCards = lanes[target.lane];
  const sameLane = target.lane === card.lane;
  const sourceIndex = sameLane
    ? targetCards.findIndex((other) => belongsToEnvironment(other) && other.slug === card.slug)
    : -1;
  const remaining = targetCards.filter((_, index) => index !== sourceIndex);
  const preceding = remaining.slice(0, target.index).filter(belongsToEnvironment);
  if (
    sameLane &&
    (sourceIndex === -1
      ? target.index === card.index
      : preceding.length === targetCards.slice(0, sourceIndex).filter(belongsToEnvironment).length)
  ) {
    return { kind: "none" };
  }

  const before = preceding.at(-1);
  const after = remaining.slice(target.index).find(belongsToEnvironment);
  // Saved indexes include cards that are filtered out or absent from the live read.
  const anchor = before ?? after;
  let index = 0;
  if (anchor !== undefined) {
    index = anchor.index + (before === undefined ? 0 : 1);
    if (sameLane && card.index < anchor.index) index--;
  }
  return { kind: "move", edit: { kind: "move", slug: card.slug, lane: target.lane, index } };
}

export type PairHealth = "healthy" | "late" | "degraded" | "maintenance" | "closing";

export function pairHealth(
  state: PluginRunPairState | null,
  flags: ReadonlyArray<string>,
): PairHealth | null {
  if (state === null || state === "closed") return null;
  if (state === "closing") return "closing";
  if (state === "degraded" || flags.some((flag) => flag.startsWith("pair-degraded"))) {
    return "degraded";
  }
  if (state === "maintenance") return "maintenance";
  if (flags.some((flag) => flag.startsWith("heartbeat-late"))) return "late";
  return "healthy";
}

const OPEN_PAIR_STATES: ReadonlySet<PluginRunPairState> = new Set([
  "running",
  "degraded",
  "maintenance",
]);

export interface BoardCardActions {
  readonly move: boolean;
  readonly close: boolean;
}

export function boardCardActions(input: {
  readonly card: Pick<BoardCard, "interactive" | "closed">;
  readonly board: PluginBoardState | undefined;
  readonly canMove: boolean;
  readonly canClose: boolean;
}): BoardCardActions {
  const { card, board } = input;
  // A server without board state predates the move and close commands.
  const writable =
    card.interactive &&
    card.closed === null &&
    board !== undefined &&
    board.unreadable === undefined;
  return { move: writable && input.canMove, close: writable && input.canClose };
}

export function closeDialogTarget(
  card: BoardCard,
  kind: CloseDialogTarget["kind"],
  environmentLabel: string | null,
  interactive: boolean,
): CloseDialogTarget {
  return {
    environmentLabel,
    slug: card.slug,
    title: card.title,
    kind,
    suggested: suggestedOutcome(card),
    checkout: card.checkout,
    pairOpen: card.pairState !== null && OPEN_PAIR_STATES.has(card.pairState),
    interactive,
  };
}

/** Closes toward the suggestion: a drop only when a drop is suggested, else the default close. */
export function reviewCloseKind(card: BoardCard): CloseDialogTarget["kind"] {
  return suggestedOutcome(card) === "dropped" ? "dropped" : "done";
}

export type BoardNotice =
  | {
      readonly kind: "read-failed";
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly minutesAgo: number | null;
    }
  | {
      readonly kind: "dispatch-missing";
      readonly environmentId: EnvironmentId;
      readonly label: string;
    }
  | {
      readonly kind: "board-unreadable";
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly detail: string;
    };

export const dispatchMissing = (state: PluginLiveState | null): boolean =>
  state?.dispatch?.dp.status === "missing";

export function boardNotices(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly state: PluginLiveState | null;
  }>,
  nowMs: number,
): ReadonlyArray<BoardNotice> {
  const notices: BoardNotice[] = [];
  for (const { environmentId, label, state } of environments) {
    if (state === null) continue;
    if (dispatchMissing(state)) {
      notices.push({ kind: "dispatch-missing", environmentId, label });
      continue;
    }
    if (state.readFailure) {
      const readMs = state.readAt === undefined ? Number.NaN : Date.parse(state.readAt);
      notices.push({
        kind: "read-failed",
        environmentId,
        label,
        minutesAgo: Number.isFinite(readMs)
          ? Math.max(0, Math.floor((nowMs - readMs) / 60_000))
          : null,
      });
    }
    const unreadable = state.board?.unreadable;
    if (unreadable !== undefined) {
      notices.push({ kind: "board-unreadable", environmentId, label, detail: unreadable });
    }
  }
  return notices;
}

export interface BoardProjectOption {
  readonly root: string;
  readonly title: string;
}

/** Projects holding at least one card's checkout, plus the chosen one so the filter can be read. */
export function boardProjectOptions(
  projects: ReadonlyArray<{ readonly workspaceRoot: string; readonly title: string }>,
  cards: ReadonlyArray<Pick<BoardCard, "repoRoots">>,
  selected: string | null,
): ReadonlyArray<BoardProjectOption> {
  const byRoot = new Map<string, BoardProjectOption>();
  for (const { workspaceRoot, title } of projects) {
    if (byRoot.has(workspaceRoot)) continue;
    if (!cards.some(({ repoRoots }) => matchesProjectRoot(repoRoots, workspaceRoot))) continue;
    byRoot.set(workspaceRoot, { root: workspaceRoot, title: title || workspaceRoot });
  }
  if (selected !== null && !byRoot.has(selected)) {
    byRoot.set(selected, {
      root: selected,
      title: projects.find(({ workspaceRoot }) => workspaceRoot === selected)?.title || selected,
    });
  }
  return [...byRoot.values()].toSorted(
    (a, b) => a.title.localeCompare(b.title) || (a.root < b.root ? -1 : a.root > b.root ? 1 : 0),
  );
}

/** Open cards for the cleanup table, longest idle first; an unknown time sorts after every known one. */
export function reviewCards(cards: ReadonlyArray<BoardCard>): ReadonlyArray<BoardCard> {
  const activityMs = (card: BoardCard) =>
    card.activityAt === null ? Number.NaN : Date.parse(card.activityAt);
  return cards
    .filter((card) => card.closed === null)
    .toSorted((a, b) => {
      const aMs = activityMs(a);
      const bMs = activityMs(b);
      const aKnown = Number.isFinite(aMs);
      const bKnown = Number.isFinite(bMs);
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      if (aKnown && bKnown && aMs !== bMs) return aMs - bMs;
      return a.title.localeCompare(b.title) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
}

/** The live inputs for the cards; an environment without dispatch installed contributes none. */
export function boardEnvironmentInputs(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly state: PluginLiveState | null;
    readonly memberActivity: BoardEnvironmentInput["memberActivity"];
  }>,
  labels: ReadonlyMap<EnvironmentId, string>,
  connected: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<BoardEnvironmentInput> {
  return environments.map(({ environmentId, state, memberActivity }) => ({
    environmentId,
    label: labels.get(environmentId) ?? environmentId,
    online: connected.includes(environmentId),
    state: dispatchMissing(state) ? null : state,
    memberActivity,
  }));
}

/** Null when the environment sends no board state, since a move must name the revision it saw. */
export function boardMoveInput(
  card: Pick<BoardCard, "slug">,
  column: PluginBoardColumn,
  board: PluginBoardState | undefined,
): PluginBoardMoveInput | null {
  return board === undefined ? null : { slug: card.slug, column, expectedRevision: board.revision };
}

export function boardEditInput(
  edit: PluginBoardEdit,
  board: PluginBoardState | null | undefined,
): PluginBoardMoveInput | null {
  return board == null ? null : { edit, expectedRevision: board.revision };
}

const isPluginCardError = Schema.is(PluginCardError);

export type BoardMoveFailure =
  | { readonly kind: "conflict" }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "unknown" };

/** Only a PluginCardError proves the server refused; anything else may still have moved the card. */
export function boardMoveFailure(error: unknown): BoardMoveFailure {
  if (!isPluginCardError(error)) return { kind: "unknown" };
  return error.reason === "placement-conflict"
    ? { kind: "conflict" }
    : { kind: "refused", message: error.message };
}
