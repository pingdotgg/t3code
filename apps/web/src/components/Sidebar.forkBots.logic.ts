import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";

import type { SidebarListItem } from "./Sidebar.logic";

export type BotThread = Parameters<typeof hasUnseenCompletion>[0] &
  Parameters<typeof isThreadWorking>[0] &
  Pick<
    EnvironmentThreadShell,
    | "environmentId"
    | "id"
    | "title"
    | "botId"
    | "settledOverride"
    | "botReport"
    | "botReply"
    | "latestRunAgentSent"
  >;

/** The one signal a bot row's status slot shows, strongest first. */
export type BotRowState = "asking" | "replied" | "failed" | "working" | "asks" | "quiet";

/** A bot the user should look at: shown, counted, and docked. */
function botWantsYou(state: BotRowState): boolean {
  return state === "asking" || state === "replied" || state === "failed" || state === "asks";
}

/** What a bot's dot says, colored by the kind of notice rather than by the bot. */
export type BotNotice = "asking" | "replied" | "failed";

export function botNotice(state: BotRowState): BotNotice | null {
  return state === "asking" || state === "replied" || state === "failed" ? state : null;
}

/** The bot answered a run the user started and they have not opened the thread since. */
export function botReplied(
  thread: Pick<BotThread, "botReply" | "settledOverride" | "lastVisitedAt">,
): boolean {
  const reply = thread.botReply;
  if (!reply || thread.settledOverride === "settled") return false;
  if (!thread.lastVisitedAt) return true;
  return Date.parse(reply.completedAt) > Date.parse(thread.lastVisitedAt);
}

/** The asks a bot reported at the end of its last run. A settled helper thread has none. */
export function botAsks(thread: Pick<BotThread, "botReport" | "settledOverride">) {
  if (thread.settledOverride === "settled") return 0;
  return thread.botReport?.asks ?? 0;
}

/** The messages and acts the bot says are the user's own to do, kept apart from asks. */
export function botOwed(thread: Pick<BotThread, "botReport" | "settledOverride">) {
  if (thread.settledOverride === "settled") return 0;
  return thread.botReport?.owed ?? 0;
}

/** The asks a row's badge shows: none while Awaiting Input, Failed, or the spinner holds the slot. */
export function botRowAsks(
  state: BotRowState,
  thread: Pick<BotThread, "botReport" | "settledOverride">,
) {
  return state === "asks" ? botAsks(thread) : 0;
}

/** The owed count a row shows beside its asks, under the same rule. */
export function botRowOwed(
  state: BotRowState,
  thread: Pick<BotThread, "botReport" | "settledOverride">,
) {
  return state === "asks" ? botOwed(thread) : 0;
}

export function botAsksDue(thread: Pick<BotThread, "botReport" | "settledOverride">) {
  return botAsks(thread) + botOwed(thread) > 0 && thread.botReport?.due === true;
}

export function botRowState(thread: BotThread): BotRowState {
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.interactionMode === "plan" &&
      thread.hasActionableProposedPlan &&
      !isThreadWorking(thread))
  ) {
    return "asking";
  }
  if (botReplied(thread)) return "replied";
  // A run another bot started is between the two bots, so it lights nothing here.
  const ownRun = thread.latestRunAgentSent !== true;
  if (ownRun && thread.settledOverride !== "settled" && thread.latestRun?.status === "failed") {
    return "failed";
  }
  if (ownRun && isThreadWorking(thread)) return "working";
  return botAsks(thread) + botOwed(thread) > 0 ? "asks" : "quiet";
}

/** Bot threads leave every other section, so settling or pinning a bot never moves it. */
export function splitBotThreads<T extends Pick<EnvironmentThreadShell, "botId">>(
  threads: readonly T[],
) {
  const bots: T[] = [];
  const others: T[] = [];
  for (const thread of threads) (thread.botId ? bots : others).push(thread);
  return { bots, others };
}

/** A bot file's grouping fields, looked up for each bot thread. */
export interface BotGrouping {
  readonly name?: string | undefined;
  readonly group?: string | undefined;
  readonly lead?: boolean | undefined;
}

export interface BotGroupView<T> {
  readonly name: string;
  /** What the group row reads: the lead bot's name, or the group's when it has no lead. */
  readonly label: string;
  readonly open: boolean;
  /** The lead, or the first member when the group has none. */
  readonly iconThread: T;
  readonly notices: readonly BotNotice[];
  /** Every member's asks, shown on the group's row while it is collapsed. */
  readonly asks: number;
  readonly owed: number;
  readonly due: boolean;
  readonly working: boolean;
  /** Open, with quiet members the filter hides, so the row offers to show them. */
  readonly canReveal: boolean;
  /** Its quiet members are shown, by its own toggle rather than the section's Show all. */
  readonly revealed: boolean;
}

export interface BotSectionRow<T> {
  readonly thread: T;
  readonly state: BotRowState;
  /** Nothing for the user here. */
  readonly dimmed: boolean;
  /** Set on a group's lead, whose row stands for the whole group. */
  readonly group?: BotGroupView<T>;
  readonly inGroup: boolean;
  /** An ungrouped row keeps a chevron's width when groups show, so its icon lines up with theirs. */
  readonly gutter: boolean;
}

/**
 * The bots block in display order: thread rows, a header for each group with no lead, and, while
 * nesting is on, each bot's owned threads right under its row.
 */
export type BotSectionEntry<T> =
  | { readonly kind: "row"; readonly row: BotSectionRow<T> }
  | { readonly kind: "group-header"; readonly group: BotGroupView<T> }
  | { readonly kind: "owned"; readonly thread: T; readonly underMember: boolean };

/** Open threads each bot thread owns, keyed by the owner's thread key, in the order given. */
export function ownedThreadsByBot<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "ownerBotThreadId">,
>(threads: readonly T[]): Map<string, T[]> {
  const owned = new Map<string, T[]>();
  for (const thread of threads) {
    if (!thread.ownerBotThreadId) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.ownerBotThreadId));
    owned.set(key, [...(owned.get(key) ?? []), thread]);
  }
  return owned;
}

export function resolveBotsSection<T extends BotThread>(
  bots: readonly T[],
  input: {
    readonly expanded: boolean;
    readonly showAll: boolean;
    readonly routeThreadKey: string | null;
    readonly grouping?: (thread: T) => BotGrouping | null;
    readonly expandedGroups?: ReadonlySet<string>;
    /** Groups whose quiet members the user chose to see; the section's Show all overrides it. */
    readonly revealedGroups?: ReadonlySet<string>;
    /** Threads to nest under their owning bot's row, keyed by the owner's thread key. */
    readonly owned?: ReadonlyMap<string, readonly T[]> | undefined;
  },
) {
  const byTitle = (left: { thread: T }, right: { thread: T }) =>
    left.thread.title.localeCompare(right.thread.title);
  const states = bots.map((thread) => ({ thread, state: botRowState(thread) })).toSorted(byTitle);
  const keyOf = (thread: T) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const isRoute = (thread: T) => keyOf(thread) === input.routeThreadKey;
  // A collapsed section lists no owned threads, so they stay in their own sections.
  const ownedBy = (thread: T) => (input.expanded ? (input.owned?.get(keyOf(thread)) ?? []) : []);
  const hostsOwned = (thread: T) => ownedBy(thread).length > 0;
  const withOwned = (row: BotSectionRow<T>): BotSectionEntry<T>[] => [
    { kind: "row", row },
    ...ownedBy(row.thread).map((thread) => ({
      kind: "owned" as const,
      thread,
      underMember: row.inGroup,
    })),
  ];
  const shown = ({ thread, state }: { thread: T; state: BotRowState }) =>
    isRoute(thread) ||
    (input.expanded && (input.showAll || botWantsYou(state) || hostsOwned(thread)));
  const plain = ({ thread, state }: { thread: T; state: BotRowState }): BotSectionRow<T> => ({
    thread,
    state,
    dimmed: state === "quiet",
    inGroup: false,
    gutter: false,
  });

  type Unit = { name: string; asking: boolean; entries: BotSectionEntry<T>[] };
  const units: Unit[] = [];
  const groups = new Map<string, typeof states>();
  for (const entry of states) {
    // A collapsed section shows only the open thread, so groups only form while it is expanded.
    const name = input.expanded ? input.grouping?.(entry.thread)?.group : undefined;
    if (name === undefined) {
      if (shown(entry))
        units.push({
          name: entry.thread.title,
          asking: entry.state === "asking",
          entries: withOwned(plain(entry)),
        });
      continue;
    }
    groups.set(name, [...(groups.get(name) ?? []), entry]);
  }
  for (const [name, members] of groups) {
    const leads = members.filter(({ thread }) => input.grouping?.(thread)?.lead === true);
    // A settled helper thread that shares the lead's bot never stands in for the lead.
    const lead = leads.find(({ thread }) => thread.settledOverride !== "settled") ?? leads[0];
    const wantsYou = members.some(({ state }) => botWantsYou(state));
    const quiet = members.every(({ state }) => state === "quiet");
    if (
      !input.showAll &&
      !wantsYou &&
      !members.some(({ thread }) => isRoute(thread) || hostsOwned(thread))
    )
      continue;
    const open = input.expandedGroups?.has(name) ?? false;
    const revealed = !input.showAll && (input.revealedGroups?.has(name) ?? false);
    const hiddenMembers = members.filter((member) => member !== lead && !shown(member));
    const group: BotGroupView<T> = {
      name,
      label: (lead && input.grouping?.(lead.thread)?.name) || name,
      open,
      iconThread: (lead ?? members[0]!).thread,
      notices: members.flatMap(({ state }) => botNotice(state) ?? []),
      asks: members.reduce((sum, { thread }) => sum + botAsks(thread), 0),
      owed: members.reduce((sum, { thread }) => sum + botOwed(thread), 0),
      due: members.some(({ thread }) => botAsksDue(thread)),
      working: members.some(({ state }) => state === "working"),
      canReveal: open && !input.showAll && hiddenMembers.length > 0,
      revealed,
    };
    const entries: BotSectionEntry<T>[] = lead
      ? withOwned({ ...plain(lead), dimmed: open ? lead.state === "quiet" : quiet, group })
      : [{ kind: "group-header", group }];
    if (open) {
      for (const member of members.toSorted(
        (left, right) =>
          Number(right.state === "asking") - Number(left.state === "asking") ||
          byTitle(left, right),
      )) {
        if (member !== lead && (shown(member) || revealed))
          entries.push(...withOwned({ ...plain(member), inGroup: true }));
      }
    }
    units.push({
      name: group.label,
      asking: members.some(({ state }) => state === "asking"),
      entries,
    });
  }
  const sorted = units
    .toSorted(
      (left, right) =>
        Number(right.asking) - Number(left.asking) || left.name.localeCompare(right.name),
    )
    .flatMap((unit) => unit.entries);
  const hasGroups = sorted.some(
    (entry) => entry.kind === "group-header" || (entry.kind === "row" && entry.row.group),
  );
  const entries = sorted.map((entry): BotSectionEntry<T> =>
    entry.kind === "row" && hasGroups && !entry.row.inGroup && !entry.row.group
      ? { kind: "row", row: { ...entry.row, gutter: true } }
      : entry,
  );
  const rows = entries.flatMap((entry) => (entry.kind === "row" ? [entry.row] : []));
  const nested = entries.flatMap((entry) => (entry.kind === "owned" ? [entry.thread] : []));
  const needsYou = states
    .filter(({ state }) => botWantsYou(state))
    .toSorted((left, right) => Number(right.state === "asking") - Number(left.state === "asking"))
    .map(({ thread }) => thread);
  return {
    entries,
    rows,
    /** Owned threads listed here, which every other section leaves out. */
    nested,
    /** Every listed thread, bots and nested ones, top to bottom. */
    ordered: entries.flatMap((entry) =>
      entry.kind === "row" ? [entry.row.thread] : entry.kind === "owned" ? [entry.thread] : [],
    ),
    needsYou,
    needsYouCount: needsYou.length,
    working: states.some(({ state }) => state === "working"),
  };
}

/** The drag projection rebuilds from the Pinned header down; the bots block above it stays put. */
export function botsBlock(items: readonly SidebarListItem[]): SidebarListItem[] {
  const pinnedAt = items.findIndex(
    (item) => item.kind === "marker" && item.marker === "pinned-header",
  );
  return pinnedAt === -1 ? [] : items.slice(0, pinnedAt);
}

/** One thread per bot for a fleet-wide `/here`: its live thread over a settled helper. */
export function forkBotSessionTargets<T extends Pick<BotThread, "botId" | "settledOverride">>(
  threads: readonly T[],
): T[] {
  const byBot = new Map<string, T>();
  for (const thread of threads) {
    if (!thread.botId) continue;
    const current = byBot.get(thread.botId);
    if (
      current === undefined ||
      (current.settledOverride === "settled" && thread.settledOverride !== "settled")
    ) {
      byBot.set(thread.botId, thread);
    }
  }
  return [...byBot.values()];
}
