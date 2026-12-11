import type {
  OrchestrationV2ThreadShell,
  PluginInitiativeBoard,
  PluginInitiativeDecision,
  PluginLiveCliSession,
  PluginLiveInitiative,
  PluginLiveState,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export interface InitiativeMetric {
  readonly label: string;
  readonly value: string;
  /** Share from 0 to 1 for a bar, or null for a plain value. */
  readonly fill: number | null;
  readonly tone: "warning" | null;
  readonly tooltip: string;
}

export interface InitiativeNeedsYouItem extends PluginInitiativeDecision {
  readonly threadId: ThreadId | null;
  readonly answerableInPlace: boolean;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function share(part: number, total: number): number | null {
  return total > 0 ? Math.min(1, Math.max(0, part / total)) : null;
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

const SPEND_TOOLTIPS = {
  exact: msg("Exact", { $context: "how precise a spend total is" }),
  estimated: msg("Estimated", { $context: "how precise a spend total is" }),
  incomplete: msg("Incomplete: some runs have no cost yet"),
  unknown: msg("Unknown", { $context: "how precise a spend total is" }),
} as const;

function spendMetric(
  spend: PluginLiveInitiative["spend"],
  resolve: MessageResolver,
): InitiativeMetric {
  const approximate = spend.state === "estimated" || spend.state === "incomplete";
  return {
    label: resolve(msg("Spend", { $context: "noun, money spent on runs" })),
    value:
      spend.usd === null
        ? resolve(msg("Unknown", { $context: "a spend total with no value" }))
        : `${approximate ? "~" : ""}$${spend.usd.toFixed(2)}`,
    fill: null,
    tone: null,
    tooltip: resolve(SPEND_TOOLTIPS[spend.state]),
  };
}

type Wave = PluginLiveInitiative["wave"];

const waveLabel = (wave: Wave, resolve: MessageResolver) =>
  resolve(msg("Wave {current} of {total}", { current: wave.current, total: wave.total }));

const noneValue = (resolve: MessageResolver) =>
  resolve(msg("None", { $context: "a metric with nothing to count" }));

const wavePartsValue = (wave: Wave, resolve: MessageResolver) =>
  wave.partsTotal > 0
    ? resolve(
        msg("{settled} of {total, plural, one {{total} part} other {{total} parts}}", {
          settled: wave.partsSettled,
          total: wave.partsTotal,
        }),
      )
    : noneValue(resolve);

export function initiativeMetrics(
  initiative: PluginLiveInitiative,
  resolve: MessageResolver = m,
): ReadonlyArray<InitiativeMetric> {
  const { wave, settled, running, openDecisions, spend } = initiative;
  return [
    ...(wave.total === 0
      ? []
      : [
          {
            label: waveLabel(wave, resolve),
            value: wavePartsValue(wave, resolve),
            fill: share(wave.partsSettled, wave.partsTotal),
            tone: null,
            tooltip: resolve(
              msg("Parts settled in wave {current} of {total}", {
                current: wave.current,
                total: wave.total,
              }),
            ),
          },
        ]),
    {
      label: resolve(msg("Runs settled")),
      value:
        settled.total > 0
          ? resolve(msg("{count} of {total}", { count: settled.count, total: settled.total }))
          : noneValue(resolve),
      fill: share(settled.count, settled.total),
      tone: null,
      tooltip: resolve(msg("Runs settled out of all runs started")),
    },
    {
      label: resolve(msg("Running", { $context: "status of a check, phase or run" })),
      value: `${running}`,
      fill: null,
      tone: null,
      tooltip: resolve(msg("Runs working right now")),
    },
    {
      label: resolve(msg("Decisions", { $context: "noun, choices agents ask for" })),
      value:
        openDecisions > 0
          ? resolve(msg("{count} open", { count: openDecisions }))
          : noneValue(resolve),
      fill: null,
      tone: openDecisions > 0 ? "warning" : null,
      tooltip: resolve(msg("Decisions waiting for an answer")),
    },
    spendMetric(spend, resolve),
  ];
}

export function formatAsOf(asOf: string, now: string, resolve: MessageResolver = m): string {
  const elapsed = Date.parse(now) - Date.parse(asOf);
  if (!(elapsed >= MINUTE_MS)) return resolve(msg("updated just now"));
  if (elapsed < HOUR_MS) {
    return resolve(msg("updated {count}m ago", { count: Math.floor(elapsed / MINUTE_MS) }));
  }
  if (elapsed < DAY_MS) {
    return resolve(msg("updated {count}h ago", { count: Math.floor(elapsed / HOUR_MS) }));
  }
  return resolve(msg("updated {count}d ago", { count: Math.floor(elapsed / DAY_MS) }));
}

type MemberShell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "latestUserMessageAt" | "latestUserAuthoredMessageAt"
>;

/**
 * The newest person-authored message time of every thread an open initiative names. A server
 * that predates the authored time leaves it absent, so the plain user-message time stands in.
 */
export function initiativeMemberActivity(
  state: PluginLiveState | null,
  threads: ReadonlyArray<MemberShell>,
): ReadonlyMap<ThreadId, string | null> {
  const members = new Set<ThreadId>();
  for (const initiative of openInitiatives(state)) {
    if (initiative.orchestratorThreadId !== null) members.add(initiative.orchestratorThreadId);
    for (const part of initiative.parts)
      for (const threadId of part.threadIds) members.add(threadId);
  }
  const activity = new Map<ThreadId, string | null>();
  if (members.size === 0) return activity;
  for (const thread of threads) {
    if (!members.has(thread.id)) continue;
    const at =
      thread.latestUserAuthoredMessageAt === undefined
        ? thread.latestUserMessageAt
        : thread.latestUserAuthoredMessageAt;
    activity.set(thread.id, at === null ? null : DateTime.formatIso(at));
  }
  return activity;
}

/** Loading only until some environment answers; an offline one with nothing cached never will. */
export function boardIsLoading(
  environments: ReadonlyArray<{
    readonly online: boolean;
    readonly status: "loading" | "ready" | "failed";
    readonly state: PluginLiveState | null;
  }>,
): boolean {
  const online = environments.filter((environment) => environment.online);
  return (
    online.length > 0 &&
    online.every(({ status }) => status === "loading") &&
    environments.every(({ state }) => state === null)
  );
}
