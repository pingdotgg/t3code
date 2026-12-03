import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  type BotGroups,
  botWorkersBoard,
  workerStatus,
} from "@t3tools/client-runtime/state/thread-grouping";
import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { msg } from "gt-react";
import { create } from "zustand";

import { m } from "~/i18n/messages";

export const botKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** The Bot a route belongs to: the Bot itself, or the Bot whose worker it is. */
export function botForRoute(
  groups: BotGroups<EnvironmentThreadShell>,
  allThreads: ReadonlyArray<EnvironmentThreadShell>,
  routeThreadKey: string | null,
): EnvironmentThreadShell | null {
  if (routeThreadKey === null) return null;
  const direct = groups.bots.find((bot) => botKeyOf(bot) === routeThreadKey);
  if (direct) return direct;
  const thread = allThreads.find((candidate) => botKeyOf(candidate) === routeThreadKey);
  const leader = thread?.groupedUnderThreadId;
  if (thread === undefined || leader == null) return null;
  return (
    groups.bots.find((bot) => bot.environmentId === thread.environmentId && bot.id === leader) ??
    null
  );
}

export interface BotSession {
  readonly key: string;
  readonly bot: EnvironmentThreadShell;
  readonly thread: EnvironmentThreadShell;
  readonly pullRequest: ThreadPullRequestLink | null;
  readonly settled: boolean;
  readonly snoozed: boolean;
}

interface NeedBase {
  readonly key: string;
  readonly bot: EnvironmentThreadShell;
  readonly title: string;
  readonly detail: string;
  readonly at: string;
}

export type BotNeed =
  | (NeedBase & {
      readonly kind: "pr";
      readonly thread: EnvironmentThreadShell;
      readonly link: ThreadPullRequestLink;
    })
  | (NeedBase & { readonly kind: "ask"; readonly thread: EnvironmentThreadShell });

/** The pull request a session is about: an open one first, then the newest. */
function leadPullRequest(thread: EnvironmentThreadShell): ThreadPullRequestLink | null {
  const links = thread.pullRequests ?? [];
  return (
    links.find((link) => link.snapshot?.state === "open") ??
    links.toSorted((left, right) => right.linkedAt.localeCompare(left.linkedAt))[0] ??
    null
  );
}

function botSessions(
  bot: EnvironmentThreadShell,
  groups: BotGroups<EnvironmentThreadShell>,
  now: string,
): BotSession[] {
  const board = botWorkersBoard(groups, botKeyOf(bot));
  return [...board.needsYou, ...board.working, ...board.done].map((thread) => ({
    key: botKeyOf(thread),
    bot,
    thread,
    pullRequest: leadPullRequest(thread),
    settled: thread.settledOverride === "settled",
    snoozed: effectiveSnoozed(thread, { now }),
  }));
}

function botNeeds(bot: EnvironmentThreadShell, sessions: ReadonlyArray<BotSession>): BotNeed[] {
  const needs: BotNeed[] = [];
  const open = sessions.filter((session) => !session.settled && !session.snoozed);
  if (workerStatus(bot) === "needs-input") {
    needs.push({
      key: `ask:${botKeyOf(bot)}`,
      kind: "ask",
      bot,
      title: bot.hasPendingApprovals ? m(msg("Approve a request")) : m(msg("Answer a question")),
      detail: "",
      at: bot.pendingUserInputAt ?? bot.updatedAt,
      thread: bot,
    });
  }
  for (const session of open) {
    if (!session.thread.hasPendingApprovals) continue;
    needs.push({
      key: `ask:${session.key}`,
      kind: "ask",
      bot,
      title: m(msg`Approve ${{ title: session.thread.title }}`),
      detail: "",
      at: session.thread.updatedAt,
      thread: session.thread,
    });
  }
  const covered = new Set<string>();
  for (const session of open) {
    const link = session.pullRequest;
    if (link?.snapshot?.state !== "open" || link.snapshot.isDraft || covered.has(link.url)) {
      continue;
    }
    covered.add(link.url);
    needs.push({
      key: `pr:${link.url}`,
      kind: "pr",
      bot,
      title: link.snapshot.title,
      detail:
        link.snapshot.checksState === "failing"
          ? m(msg("Checks are failing."))
          : m(msg("Ready for review.")),
      at: link.snapshot.updatedAt ?? link.linkedAt,
      thread: session.thread,
      link,
    });
  }
  return needs;
}

/**
 * The Bots space: what waits on the user and every session, across all Bots or one. Settled and
 * snoozed sessions fold away, the same as threads in the sidebar.
 */
export function buildBotsSpace(input: {
  readonly bots: ReadonlyArray<EnvironmentThreadShell>;
  readonly groups: BotGroups<EnvironmentThreadShell>;
  readonly now: string;
}) {
  const sessions: BotSession[] = [];
  const needs: BotNeed[] = [];
  for (const bot of input.bots) {
    const own = botSessions(bot, input.groups, input.now);
    sessions.push(...own);
    needs.push(...botNeeds(bot, own));
  }
  needs.sort((left, right) => right.at.localeCompare(left.at));
  return {
    needs,
    sessions: sessions.filter((session) => !session.settled && !session.snoozed),
    snoozed: sessions.filter((session) => !session.settled && session.snoozed),
    settled: sessions.filter((session) => session.settled),
  };
}

/**
 * Which Bots the space shows, the way the thread list scopes projects: none picked means all. Only
 * the filter control changes it; opening a Bot or a session leaves it alone.
 */
const useBotScopeStore = create<{
  readonly keys: ReadonlyArray<string>;
  readonly set: (keys: ReadonlyArray<string>) => void;
}>((setState) => ({
  keys: [],
  set: (keys) => setState({ keys }),
}));

export function useBotScope() {
  const { keys, set } = useBotScopeStore();
  return {
    keys,
    set,
    toggle: (key: string) =>
      set(keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key]),
  };
}

export type SidebarMode = "threads" | "bots";

/**
 * Whether the sidebar lists threads or Bots. A Bot or one of its sessions opens on Bots; a switch
 * the user makes holds until the route changes.
 */
const useSidebarModeStore = create<{
  readonly routeKey: string | null;
  readonly mode: SidebarMode | null;
  readonly set: (routeKey: string | null, mode: SidebarMode) => void;
}>((setState) => ({
  routeKey: null,
  mode: null,
  set: (routeKey, mode) => setState({ routeKey, mode }),
}));

export function useSidebarMode(routeKey: string | null, routeIsBot: boolean) {
  const stored = useSidebarModeStore();
  const mode: SidebarMode =
    stored.mode !== null && stored.routeKey === routeKey
      ? stored.mode
      : routeIsBot
        ? "bots"
        : "threads";
  return { mode, set: (next: SidebarMode) => stored.set(routeKey, next) };
}
