import type {
  EnvironmentId,
  PluginInitiativeBoard,
  PluginInitiativeDecision,
  PluginLiveCliSession,
  PluginLiveInitiative,
  PluginLiveState,
  ThreadId,
} from "@t3tools/contracts";

export interface EnvironmentLiveState {
  readonly environmentId: EnvironmentId;
  readonly state: PluginLiveState | null;
}

export interface InitiativeMetric {
  readonly label: string;
  readonly value: string;
  /** Share from 0 to 1 for a bar, or null for a plain value. */
  readonly fill: number | null;
  readonly tone: "warning" | null;
  readonly tooltip: string;
}

export interface InitiativeSidebarGroup {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly label: string;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly endLabel: string;
}

export interface BoardInitiative {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly initiative: PluginLiveInitiative;
  readonly metrics: ReadonlyArray<InitiativeMetric>;
  readonly active: boolean;
}

export interface InitiativeNeedsYouItem extends PluginInitiativeDecision {
  readonly threadId: ThreadId | null;
  readonly answerableInPlace: boolean;
}

export interface InitiativeProgress {
  readonly wave: { readonly current: number; readonly total: number };
  readonly parts: { readonly merged: number; readonly settled: number; readonly total: number };
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function share(part: number, total: number): number | null {
  return total > 0 ? Math.min(1, Math.max(0, part / total)) : null;
}

function initiativeKey(environmentId: EnvironmentId, slug: string): string {
  return `${environmentId}:${slug}`;
}

function openInitiatives(state: PluginLiveState | null): ReadonlyArray<PluginLiveInitiative> {
  return state === null ? [] : state.initiatives.filter((initiative) => !initiative.closed);
}

export function liveInitiative(
  state: PluginLiveState | null,
  slug: string,
): PluginLiveInitiative | null {
  return (
    state?.initiatives.find((initiative) => initiative.slug === slug && !initiative.closed) ?? null
  );
}

export function initiativeProgress(initiative: PluginLiveInitiative): InitiativeProgress {
  const { current, total } = initiative.wave;
  let merged = 0;
  let settled = 0;
  for (const { status } of initiative.parts) {
    if (status === "merged") merged++;
    if (status === "gate-pass" || status === "mr-open" || status === "merged") settled++;
  }
  return { wave: { current, total }, parts: { merged, settled, total: initiative.parts.length } };
}

export function initiativeNeedsYou(
  board: PluginInitiativeBoard,
  state: PluginLiveState | null,
): ReadonlyArray<InitiativeNeedsYouItem> {
  return board.needsYou.map((decision) => {
    const threadId =
      state?.decisions.find(({ cardId }) => cardId === decision.cardId)?.threadId ?? null;
    return {
      ...decision,
      threadId,
      answerableInPlace: threadId !== null && decision.protection === null,
    };
  });
}

export function hasOpenDecision(state: PluginLiveState | null, threadId: ThreadId): boolean {
  return state !== null && state.waitingThreadIds.includes(threadId);
}

export function cliSessionForThread(
  state: PluginLiveState | null,
  threadId: ThreadId,
): PluginLiveCliSession | null {
  return state?.cliSessions?.find((session) => session.threadId === threadId) ?? null;
}

export function initiativeForThread(
  state: PluginLiveState | null,
  threadId: ThreadId,
): PluginLiveInitiative | null {
  if (state === null) return null;
  const open = openInitiatives(state);
  return (
    open.find((initiative) => initiative.orchestratorThreadId === threadId) ??
    open.find((initiative) => initiative.parts.some((part) => part.threadIds.includes(threadId))) ??
    open.find((initiative) =>
      state.children.some(
        (child) => child.threadId === threadId && child.initiative === initiative.slug,
      ),
    ) ??
    null
  );
}

function spendMetric(spend: PluginLiveInitiative["spend"]): InitiativeMetric {
  const tooltips = {
    exact: "Exact",
    estimated: "Estimated",
    incomplete: "Incomplete: some runs have no cost yet",
    unknown: "Unknown",
  } as const;
  const approximate = spend.state === "estimated" || spend.state === "incomplete";
  return {
    label: "Spend",
    value: spend.usd === null ? "Unknown" : `${approximate ? "~" : ""}$${spend.usd.toFixed(2)}`,
    fill: null,
    tone: null,
    tooltip: tooltips[spend.state],
  };
}

type Wave = PluginLiveInitiative["wave"];

const waveLabel = (wave: Wave) => `Wave ${wave.current} of ${wave.total}`;

const wavePartsValue = (wave: Wave) =>
  wave.partsTotal > 0 ? `${wave.partsSettled} of ${wave.partsTotal} parts` : "None";

export function initiativeMetrics(
  initiative: PluginLiveInitiative,
): ReadonlyArray<InitiativeMetric> {
  const { wave, settled, running, openDecisions, spend } = initiative;
  return [
    ...(wave.total === 0
      ? []
      : [
          {
            label: waveLabel(wave),
            value: wavePartsValue(wave),
            fill: share(wave.partsSettled, wave.partsTotal),
            tone: null,
            tooltip: `Parts settled in wave ${wave.current} of ${wave.total}`,
          },
        ]),
    {
      label: "Runs settled",
      value: settled.total > 0 ? `${settled.count} of ${settled.total}` : "None",
      fill: share(settled.count, settled.total),
      tone: null,
      tooltip: "Runs settled out of all runs started",
    },
    {
      label: "Running",
      value: `${running}`,
      fill: null,
      tone: null,
      tooltip: "Runs working right now",
    },
    {
      label: "Decisions",
      value: openDecisions > 0 ? `${openDecisions} open` : "None",
      fill: null,
      tone: openDecisions > 0 ? "warning" : null,
      tooltip: "Decisions waiting for an answer",
    },
    spendMetric(spend),
  ];
}

function distinct<T>(values: ReadonlyArray<T>): ReadonlyArray<T> {
  return [...new Set(values)];
}

function initiativeThreadIds(
  state: PluginLiveState,
  initiative: PluginLiveInitiative,
): ReadonlyArray<ThreadId> {
  const ids: ThreadId[] = [];
  if (initiative.orchestratorThreadId !== null) ids.push(initiative.orchestratorThreadId);
  for (const part of initiative.parts) ids.push(...part.threadIds);
  for (const child of state.children) {
    if (child.initiative === initiative.slug && child.threadId !== null) ids.push(child.threadId);
  }
  return distinct(ids);
}

function groupEndLabel(wave: Wave): string {
  const partsLabel = wave.partsTotal > 0 ? `${wavePartsValue(wave)} settled` : "";
  if (wave.total === 0) return partsLabel;
  return partsLabel === "" ? waveLabel(wave) : `${waveLabel(wave)} · ${partsLabel}`;
}

export function initiativeSidebarGroups(
  states: ReadonlyArray<EnvironmentLiveState>,
): ReadonlyArray<InitiativeSidebarGroup> {
  const groups: InitiativeSidebarGroup[] = [];
  for (const { environmentId, state } of states) {
    if (state === null) continue;
    const runSlugs = new Set(state.runs?.map((run) => run.slug));
    for (const initiative of openInitiatives(state)) {
      if (runSlugs.has(initiative.slug)) continue;
      const threadIds = initiativeThreadIds(state, initiative);
      if (threadIds.length === 0) continue;
      groups.push({
        key: initiativeKey(environmentId, initiative.slug),
        environmentId,
        slug: initiative.slug,
        label: initiative.title ?? initiative.slug,
        threadIds,
        endLabel: groupEndLabel(initiative.wave),
      });
    }
  }
  return groups.toSorted(
    (a, b) => a.label.localeCompare(b.label) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

function asOfMs(asOf: string): number {
  const ms = Date.parse(asOf);
  return Number.isNaN(ms) ? 0 : ms;
}

export function boardInitiatives(
  states: ReadonlyArray<EnvironmentLiveState>,
): ReadonlyArray<BoardInitiative> {
  const items: BoardInitiative[] = [];
  for (const { environmentId, state } of states) {
    for (const initiative of openInitiatives(state)) {
      items.push({
        key: initiativeKey(environmentId, initiative.slug),
        environmentId,
        initiative,
        metrics: initiativeMetrics(initiative),
        active: initiative.running > 0 || initiative.openDecisions > 0,
      });
    }
  }
  return items.toSorted(
    (a, b) =>
      Number(b.active) - Number(a.active) ||
      asOfMs(b.initiative.asOf) - asOfMs(a.initiative.asOf) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

const PART_STATUS_LABELS: Readonly<Record<string, string>> = {
  planned: "Planned",
  "mr-open": "MR open",
  "gate-fail": "Gate failed",
  "gate-pass": "Gate passed",
  merged: "Merged",
};

export const partStatusLabel = (status: string) => PART_STATUS_LABELS[status] ?? status;

export function formatAsOf(asOf: string, now: string): string {
  const elapsed = Date.parse(now) - Date.parse(asOf);
  if (!(elapsed >= MINUTE_MS)) return "updated just now";
  if (elapsed < HOUR_MS) return `updated ${Math.floor(elapsed / MINUTE_MS)}m ago`;
  if (elapsed < DAY_MS) return `updated ${Math.floor(elapsed / HOUR_MS)}h ago`;
  return `updated ${Math.floor(elapsed / DAY_MS)}d ago`;
}
