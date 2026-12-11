import type {
  OrchestrationV2ThreadShell,
  PluginAgentRun,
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

import { spendTone } from "./board/board.logic";
import { PART_BUCKET_ORDER, partBucket, partBucketLabel } from "./initiativeProgress.logic";

export interface InitiativeMetric {
  readonly label: string;
  readonly value: string;
  /** Share from 0 to 1 for a bar, or null for a plain value. */
  readonly fill: number | null;
  readonly tone: "error" | "warning" | null;
  readonly tooltip: string;
  /** Set only when the server sent the list; the section lists these in the row's tooltip. */
  readonly agents?: ReadonlyArray<PluginAgentRun>;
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
  const { usd, ceilingUsd = null } = spend;
  const amount = usd === null ? null : `${approximate ? "~" : ""}$${usd.toFixed(2)}`;
  const value =
    amount === null
      ? resolve(msg("Unknown", { $context: "a spend total with no value" }))
      : ceilingUsd === null
        ? amount
        : resolve(
            msg("{spent} of {ceiling}", { spent: amount, ceiling: `$${ceilingUsd.toFixed(2)}` }),
          );
  return {
    label: resolve(msg("Spend", { $context: "noun, money spent on runs" })),
    value,
    fill: usd !== null && ceilingUsd !== null ? share(usd, ceilingUsd) : null,
    tone: usd !== null && ceilingUsd !== null ? spendTone(usd, ceilingUsd) : null,
    tooltip: resolve(SPEND_TOOLTIPS[spend.state]),
  };
}

const waveLabel = (wave: PluginLiveInitiative["wave"], resolve: MessageResolver) =>
  resolve(msg("Wave {current} of {total}", { current: wave.current, total: wave.total }));

const noneValue = (resolve: MessageResolver) =>
  resolve(msg("None", { $context: "a metric with nothing to count" }));

function waveMetric(
  { wave, parts }: PluginLiveInitiative,
  resolve: MessageResolver,
): ReadonlyArray<InitiativeMetric> {
  if (wave.total === 0) return [];
  const merged = parts.filter(({ status }) => status === "merged").length;
  const buckets = PART_BUCKET_ORDER.flatMap((bucket) => {
    const count = parts.filter(({ status }) => partBucket(status, false) === bucket).length;
    return count > 0 ? [partBucketLabel(bucket, count, resolve)] : [];
  });
  return [
    {
      label: waveLabel(wave, resolve),
      value:
        parts.length > 0
          ? resolve(msg("{merged} of {total} merged", { merged, total: parts.length }))
          : noneValue(resolve),
      fill: share(merged, parts.length),
      tone: null,
      tooltip: buckets.length > 0 ? buckets.join(" · ") : noneValue(resolve),
    },
  ];
}

export function initiativeMetrics(
  initiative: PluginLiveInitiative,
  resolve: MessageResolver = m,
): ReadonlyArray<InitiativeMetric> {
  const { running, openDecisions, spend, agents } = initiative;
  return [
    ...waveMetric(initiative, resolve),
    {
      label: resolve(msg("Agents", { $context: "noun, the models working on an initiative" })),
      value: resolve(msg("{count} running", { count: agents?.running.length ?? running })),
      fill: null,
      tone: null,
      tooltip: resolve(msg("Agents working right now")),
      ...(agents === undefined ? {} : { agents: agents.running }),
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
