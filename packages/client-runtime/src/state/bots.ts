import {
  type BotId,
  type BotListInput,
  type BotManagedThreadLink,
  type BotSummary,
  type BotThreadKind,
  type EnvironmentId,
  type ServerConfig,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createGuardedEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

const COMPOSER_BOT_MENTION_DEFAULT_LIMIT = 8;

export interface BotEnvironmentOverview {
  readonly bots: ReadonlyArray<BotSummary>;
  readonly totalCount: number;
  readonly activeCount: number;
  readonly archivedCount: number;
  readonly workingCount: number;
  readonly needsAttentionCount: number;
  readonly errorCount: number;
  readonly unreadCount: number;
  readonly pendingApprovalsCount: number;
  readonly pendingQuestionsCount: number;
  readonly mainThreadIds: ReadonlySet<ThreadId>;
}

const EMPTY_MAIN_THREAD_IDS: ReadonlySet<ThreadId> = new Set();

export const EMPTY_BOT_ENVIRONMENT_OVERVIEW: BotEnvironmentOverview = {
  bots: [],
  totalCount: 0,
  activeCount: 0,
  archivedCount: 0,
  workingCount: 0,
  needsAttentionCount: 0,
  errorCount: 0,
  unreadCount: 0,
  pendingApprovalsCount: 0,
  pendingQuestionsCount: 0,
  mainThreadIds: EMPTY_MAIN_THREAD_IDS,
};

export function isBotsCapabilityEnabled(
  config: Pick<ServerConfig, "bots"> | null | undefined,
): boolean {
  return config?.bots === true;
}

export function summarizeBotEnvironment(bots: ReadonlyArray<BotSummary>): BotEnvironmentOverview {
  if (bots.length === 0) return EMPTY_BOT_ENVIRONMENT_OVERVIEW;
  let activeCount = 0;
  let archivedCount = 0;
  let workingCount = 0;
  let needsAttentionCount = 0;
  let errorCount = 0;
  let unreadCount = 0;
  let pendingApprovalsCount = 0;
  let pendingQuestionsCount = 0;
  const mainThreadIds = new Set<ThreadId>();

  for (const bot of bots) {
    if (bot.archivedAt === null) {
      activeCount += 1;
    } else {
      archivedCount += 1;
    }
    if (bot.activity === "working") {
      workingCount += 1;
    } else if (bot.activity === "needs_approval" || bot.activity === "needs_input") {
      needsAttentionCount += 1;
    } else if (bot.activity === "error") {
      errorCount += 1;
    }
    unreadCount += bot.unreadCount;
    pendingApprovalsCount += bot.pendingApprovalsCount;
    pendingQuestionsCount += bot.pendingQuestionsCount;
    if (bot.mainThreadId !== null) {
      mainThreadIds.add(bot.mainThreadId);
    }
  }

  return {
    bots,
    totalCount: bots.length,
    activeCount,
    archivedCount,
    workingCount,
    needsAttentionCount,
    errorCount,
    unreadCount,
    pendingApprovalsCount,
    pendingQuestionsCount,
    mainThreadIds,
  };
}

/** Threads Bot Mode nests under an active bot; an archived bot's threads go back to Projects Mode. */
export function collectBotOwnedThreadIds(
  bots: ReadonlyArray<Pick<BotSummary, "id" | "mainThreadId" | "archivedAt">>,
  managedLinks: ReadonlyArray<Pick<BotManagedThreadLink, "threadId" | "botId">> = [],
): ReadonlySet<ThreadId> {
  const ids = new Set<ThreadId>();
  const activeBotIds = new Set<BotId>();
  for (const bot of bots) {
    if (bot.archivedAt !== null) continue;
    activeBotIds.add(bot.id);
    if (bot.mainThreadId !== null) {
      ids.add(bot.mainThreadId);
    }
  }
  for (const link of managedLinks) {
    if (activeBotIds.has(link.botId)) ids.add(link.threadId);
  }
  return ids;
}

export interface BotSidebarThreadCandidate {
  readonly id: string;
  readonly parentThreadId?: string | null | undefined;
}

/**
 * Hides bot-owned threads and any cycle-safe descendants from the regular project sidebar
 * so they appear nested under their owning bot in Bot Mode.
 */
export function filterOutBotOwnedSidebarThreads<T extends BotSidebarThreadCandidate>(
  threads: ReadonlyArray<T>,
  botThreadIds: ReadonlySet<string>,
): ReadonlyArray<T> {
  if (threads.length === 0 || botThreadIds.size === 0) return threads;

  let hasParentLinks = false;
  for (const thread of threads) {
    if (thread.parentThreadId !== undefined && thread.parentThreadId !== null) {
      hasParentLinks = true;
      break;
    }
  }

  const byId = hasParentLinks ? new Map<string, T>(threads.map((t) => [t.id, t])) : null;
  const memo = new Map<string, boolean>();

  const isBotOwned = (thread: T): boolean => {
    const cached = memo.get(thread.id);
    if (cached !== undefined) return cached;
    if (botThreadIds.has(thread.id)) {
      memo.set(thread.id, true);
      return true;
    }
    if (byId === null) {
      memo.set(thread.id, false);
      return false;
    }

    const visited = new Set<string>([thread.id]);
    let parentId = thread.parentThreadId ?? null;
    let owned = false;
    while (parentId !== null) {
      if (botThreadIds.has(parentId)) {
        owned = true;
        break;
      }
      const parentCached = memo.get(parentId);
      if (parentCached !== undefined) {
        owned = parentCached;
        break;
      }
      if (visited.has(parentId)) break;
      visited.add(parentId);
      const parent = byId.get(parentId);
      parentId = parent?.parentThreadId ?? null;
    }

    for (const id of visited) {
      memo.set(id, owned);
    }
    return owned;
  };

  let filteredCount = 0;
  const kept: T[] = [];
  for (const thread of threads) {
    if (isBotOwned(thread)) {
      filteredCount += 1;
    } else {
      kept.push(thread);
    }
  }
  return filteredCount === 0 ? threads : kept;
}

export interface BotMentionCandidate {
  readonly id: BotId;
  readonly handle: string;
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly archivedAt: string | null;
  readonly template?: string | undefined;
}

export interface RankComposerBotMentionsOptions {
  readonly includeArchived?: boolean;
  readonly limit?: number;
}

function splitWords(value: string): ReadonlyArray<string> {
  return value
    .toLowerCase()
    .split(/[\s\-_/.:]+/u)
    .filter((segment) => segment.length > 0);
}

function scoreBotMentionCandidate(
  bot: BotMentionCandidate,
  normalizedQuery: string,
): number | null {
  const handle = bot.handle.toLowerCase();
  const name = bot.name.toLowerCase();

  if (normalizedQuery.length === 0) {
    // Surface user-created bots ahead of built-in templates when browsing bare `@`.
    return bot.template === undefined ? 0 : 1;
  }

  if (handle === normalizedQuery) return 0;
  if (handle.startsWith(normalizedQuery)) return 1;
  if (name.startsWith(normalizedQuery)) return 2;

  const handleWords = splitWords(handle);
  if (handleWords.some((word) => word.startsWith(normalizedQuery))) return 3;

  const nameWords = splitWords(name);
  if (nameWords.some((word) => word.startsWith(normalizedQuery))) return 4;

  if (handle.includes(normalizedQuery) || name.includes(normalizedQuery)) return 5;

  const title = bot.title?.toLowerCase() ?? "";
  const description = bot.description?.toLowerCase() ?? "";
  if (title.includes(normalizedQuery) || description.includes(normalizedQuery)) return 6;

  return null;
}

export function formatComposerBotMention(handle: string): string {
  return `@${handle.trim().replace(/^@+/, "").toLowerCase()}`;
}

export function rankComposerBotMentions<T extends BotMentionCandidate>(
  bots: ReadonlyArray<T>,
  query: string,
  options?: RankComposerBotMentionsOptions,
): ReadonlyArray<T> {
  const includeArchived = options?.includeArchived ?? false;
  const limit = Math.max(0, options?.limit ?? COMPOSER_BOT_MENTION_DEFAULT_LIMIT);
  if (limit === 0 || bots.length === 0) return [];

  const normalizedQuery = query.trim().replace(/^@+/, "").toLowerCase();
  const scored: Array<{ readonly bot: T; readonly score: number }> = [];

  for (const bot of bots) {
    if (!includeArchived && bot.archivedAt !== null) continue;
    const score = scoreBotMentionCandidate(bot, normalizedQuery);
    if (score !== null) {
      scored.push({ bot, score });
    }
  }

  scored.sort((left, right) => {
    if (left.score !== right.score) return left.score - right.score;
    const leftArchived = left.bot.archivedAt === null ? 0 : 1;
    const rightArchived = right.bot.archivedAt === null ? 0 : 1;
    if (leftArchived !== rightArchived) return leftArchived - rightArchived;
    if (normalizedQuery.length > 0 && left.bot.handle.length !== right.bot.handle.length) {
      return left.bot.handle.length - right.bot.handle.length;
    }
    return left.bot.handle.localeCompare(right.bot.handle);
  });

  return scored.slice(0, limit).map((entry) => entry.bot);
}

export interface BotNestedThreadCandidate {
  readonly id: ThreadId;
  readonly parentThreadId?: ThreadId | null | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
}

export type BotNestedThreadOrigin = BotThreadKind | "descendant";

export interface BotNestedThreadEntry<T extends BotNestedThreadCandidate> {
  readonly threadId: ThreadId;
  readonly thread: T | null;
  readonly link: BotManagedThreadLink | null;
  readonly origin: BotNestedThreadOrigin;
  readonly depth: number;
  readonly parentThreadId: ThreadId | null;
  readonly children: ReadonlyArray<BotNestedThreadEntry<T>>;
}

export interface BotNestedThreadGroup<T extends BotNestedThreadCandidate> {
  readonly botId: BotId;
  readonly mainThreadId: ThreadId | null;
  readonly mainThread: T | null;
  readonly nestedThreads: ReadonlyArray<BotNestedThreadEntry<T>>;
  readonly flatNestedThreads: ReadonlyArray<BotNestedThreadEntry<T>>;
  readonly totalThreadCount: number;
  readonly allBotThreadIds: ReadonlySet<ThreadId>;
}

function threadSortTimestamp<T extends BotNestedThreadCandidate>(
  thread: T | null,
  link: BotManagedThreadLink | null,
): string {
  return thread?.updatedAt ?? thread?.createdAt ?? link?.createdAt ?? "";
}

function compareNestedNode<T extends BotNestedThreadCandidate>(
  leftId: ThreadId,
  rightId: ThreadId,
  threadsById: ReadonlyMap<ThreadId, T>,
  linksById: ReadonlyMap<ThreadId, BotManagedThreadLink>,
): number {
  const leftTs = threadSortTimestamp(
    threadsById.get(leftId) ?? null,
    linksById.get(leftId) ?? null,
  );
  const rightTs = threadSortTimestamp(
    threadsById.get(rightId) ?? null,
    linksById.get(rightId) ?? null,
  );
  if (leftTs !== rightTs) return rightTs.localeCompare(leftTs);
  return leftId.localeCompare(rightId);
}

/**
 * Builds a deterministic, cycle-safe nested thread hierarchy for a single bot from its
 * `mainThreadId`, `bot_thread_links`, and the loaded thread list.
 */
export function groupBotNestedThreads<T extends BotNestedThreadCandidate>(
  bot: Pick<BotSummary, "id" | "mainThreadId">,
  managedLinks: ReadonlyArray<BotManagedThreadLink>,
  threads: ReadonlyArray<T>,
): BotNestedThreadGroup<T> {
  const threadsById = new Map<ThreadId, T>();
  for (const thread of threads) {
    threadsById.set(thread.id, thread);
  }

  const linksById = new Map<ThreadId, BotManagedThreadLink>();
  for (const link of managedLinks) {
    if (link.botId !== bot.id) continue;
    linksById.set(link.threadId, link);
  }

  const allBotThreadIds = new Set<ThreadId>();
  if (bot.mainThreadId !== null) {
    allBotThreadIds.add(bot.mainThreadId);
  }
  for (const threadId of linksById.keys()) {
    allBotThreadIds.add(threadId);
  }

  // Include any thread whose parent chain reaches a thread already owned by this bot.
  const resolvesToBot = (startId: ThreadId): boolean => {
    const visited = new Set<ThreadId>();
    let current: ThreadId | null = startId;
    while (current !== null) {
      if (allBotThreadIds.has(current)) return true;
      if (visited.has(current)) return false;
      visited.add(current);
      const candidate = threadsById.get(current);
      current = candidate?.parentThreadId ?? null;
    }
    return false;
  };

  for (const thread of threads) {
    if (allBotThreadIds.has(thread.id)) continue;
    if (thread.parentThreadId !== undefined && thread.parentThreadId !== null) {
      if (resolvesToBot(thread.parentThreadId)) {
        allBotThreadIds.add(thread.id);
      }
    }
  }

  const nestedIds = new Set<ThreadId>();
  for (const id of allBotThreadIds) {
    if (id !== bot.mainThreadId) {
      nestedIds.add(id);
    }
  }

  const rawParentOf = (id: ThreadId): ThreadId | null => {
    const linkParent = linksById.get(id)?.parentThreadId ?? null;
    const threadParent = threadsById.get(id)?.parentThreadId ?? null;
    const candidate = linkParent ?? threadParent;
    if (candidate === null || candidate === id) return null;
    if (candidate === bot.mainThreadId || nestedIds.has(candidate)) {
      return candidate;
    }
    return null;
  };

  const parentOf = new Map<ThreadId, ThreadId | null>();
  const childrenOf = new Map<ThreadId, Array<ThreadId>>();
  const topLevelIds: Array<ThreadId> = [];

  for (const id of nestedIds) {
    const parent = rawParentOf(id);
    if (parent === null || parent === bot.mainThreadId) {
      parentOf.set(id, parent);
      topLevelIds.push(id);
    } else {
      parentOf.set(id, parent);
      const list = childrenOf.get(parent);
      if (list === undefined) {
        childrenOf.set(parent, [id]);
      } else {
        list.push(id);
      }
    }
  }

  const sortIds = (ids: Array<ThreadId>) =>
    ids.sort((left, right) => compareNestedNode(left, right, threadsById, linksById));

  sortIds(topLevelIds);
  for (const list of childrenOf.values()) {
    sortIds(list);
  }

  const placed = new Set<ThreadId>();
  const flatNestedThreads: Array<BotNestedThreadEntry<T>> = [];

  const buildEntry = (
    threadId: ThreadId,
    depth: number,
    activeAncestors: Set<ThreadId>,
  ): BotNestedThreadEntry<T> => {
    placed.add(threadId);
    activeAncestors.add(threadId);

    const thread = threadsById.get(threadId) ?? null;
    const link = linksById.get(threadId) ?? null;
    const origin: BotNestedThreadOrigin = link?.kind ?? "descendant";
    const childIds = childrenOf.get(threadId) ?? [];
    const children: Array<BotNestedThreadEntry<T>> = [];

    const entryPlaceholderIndex = flatNestedThreads.length;
    // Reserve pre-order slot before recursing into children.
    const provisional: BotNestedThreadEntry<T> = {
      threadId,
      thread,
      link,
      origin,
      depth,
      parentThreadId: parentOf.get(threadId) ?? null,
      children,
    };
    flatNestedThreads.push(provisional);

    for (const childId of childIds) {
      if (placed.has(childId) || activeAncestors.has(childId)) continue;
      children.push(buildEntry(childId, depth + 1, activeAncestors));
    }

    activeAncestors.delete(threadId);
    const finalized: BotNestedThreadEntry<T> = {
      threadId,
      thread,
      link,
      origin,
      depth,
      parentThreadId: parentOf.get(threadId) ?? null,
      children,
    };
    flatNestedThreads[entryPlaceholderIndex] = finalized;
    return finalized;
  };

  const nestedThreads: Array<BotNestedThreadEntry<T>> = [];
  for (const id of topLevelIds) {
    if (placed.has(id)) continue;
    nestedThreads.push(buildEntry(id, 1, new Set()));
  }

  // Any remaining nodes belong to a detached cycle (e.g. A <-> B with neither pointing to mainThread).
  const cyclicOrphans = sortIds([...nestedIds].filter((id) => !placed.has(id)));
  for (const id of cyclicOrphans) {
    if (placed.has(id)) continue;
    nestedThreads.push(buildEntry(id, 1, new Set()));
  }

  const mainThread = bot.mainThreadId === null ? null : (threadsById.get(bot.mainThreadId) ?? null);
  const totalThreadCount = (bot.mainThreadId === null ? 0 : 1) + flatNestedThreads.length;

  return {
    botId: bot.id,
    mainThreadId: bot.mainThreadId,
    mainThread,
    nestedThreads,
    flatNestedThreads,
    totalThreadCount,
    allBotThreadIds,
  };
}

export interface CreateBotEnvironmentAtomsOptions {
  readonly serverConfigValueAtom?: (
    environmentId: EnvironmentId | null,
  ) => Atom.Atom<Pick<ServerConfig, "bots"> | null>;
}

const DEFAULT_BOT_LIST_INPUT: BotListInput = {};
const ALL_BOTS_LIVE_INPUT: BotListInput = { includeArchived: true };

export function createBotEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options?: CreateBotEnvironmentAtomsOptions,
) {
  const botsRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:bots:${environmentId}`)),
  );
  const inboxRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:inbox:${environmentId}`)),
  );
  const threadsRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:threads:${environmentId}`)),
  );
  const memoryRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:memory:${environmentId}`)),
  );
  const playbooksRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:playbooks:${environmentId}`)),
  );
  const routinesRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:routines:${environmentId}`)),
  );
  const handoffsRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:handoffs:${environmentId}`)),
  );
  const connectedAppsRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:connected-apps:${environmentId}`)),
  );
  const settingsRevisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:bots:rev:settings:${environmentId}`)),
  );

  const revisionAtoms = {
    bots: botsRevisionAtom,
    inbox: inboxRevisionAtom,
    threads: threadsRevisionAtom,
    memory: memoryRevisionAtom,
    playbooks: playbooksRevisionAtom,
    routines: routinesRevisionAtom,
    handoffs: handoffsRevisionAtom,
  };

  const bump = (
    registry: AtomRegistry.AtomRegistry,
    atom: Atom.Writable<number, number>,
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      registry.set(atom, registry.get(atom) + 1);
    });

  const bumpAll = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    atoms: ReadonlyArray<(id: EnvironmentId) => Atom.Writable<number, number>>,
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      for (const factory of atoms) {
        const atom = factory(environmentId);
        registry.set(atom, registry.get(atom) + 1);
      }
    });

  const subscribePermissions = createCommandPermissions(runtime, WS_METHODS.botsSubscribe);

  const live = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:live",
    tag: WS_METHODS.botsSubscribe,
  });

  const disabledAtom = Atom.make(false).pipe(Atom.withLabel("environment-data:bots:enabled:false"));
  const botsEnabledAtom = Atom.family((environmentId: EnvironmentId | null) => {
    const configAtomFactory = options?.serverConfigValueAtom;
    if (environmentId === null || configAtomFactory === undefined) {
      return disabledAtom;
    }
    return Atom.make((get) => isBotsCapabilityEnabled(get(configAtomFactory(environmentId)))).pipe(
      Atom.withLabel(`environment-data:bots:enabled:${environmentId}`),
    );
  });

  const emptySummariesAtom = Atom.make<ReadonlyArray<BotSummary>>([]).pipe(
    Atom.withLabel("environment-data:bots:summaries:empty"),
  );
  // One stream per environment carries archived bots too; narrower views filter it locally.
  const allSummariesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<BotSummary>>((get) => {
      const result = get(live({ environmentId, input: ALL_BOTS_LIVE_INPUT }));
      return AsyncResult.isSuccess(result) ? result.value.bots : [];
    }).pipe(Atom.withLabel(`environment-data:bots:summaries:all:${environmentId}`)),
  );
  // An empty list means "no bots" only once the stream has answered.
  const summariesPendingAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.isInitial(get(live({ environmentId, input: ALL_BOTS_LIVE_INPUT }))),
    ).pipe(Atom.withLabel(`environment-data:bots:summaries-pending:${environmentId}`)),
  );
  const summariesAtom = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as {
      readonly environmentId: EnvironmentId;
      readonly input: BotListInput;
    };
    const all = allSummariesAtom(environmentId);
    if (input.includeArchived === true) return all;
    return Atom.make<ReadonlyArray<BotSummary>>((get) => {
      const bots = get(all);
      const active = bots.filter((bot) => bot.archivedAt === null);
      return active.length === bots.length ? bots : active;
    }).pipe(Atom.withLabel(`environment-data:bots:summaries:${key}`));
  });

  // Changes whenever the live stream reports new activity for a bot, so per-bot queries refetch
  // work the bot did server-side without polling or another stream.
  const botLiveSignatureAtom = Atom.family((key: string) => {
    const { environmentId, botId } = JSON.parse(key) as {
      readonly environmentId: EnvironmentId;
      readonly botId: BotId;
    };
    return Atom.make((get) => {
      const bot = get(allSummariesAtom(environmentId)).find((entry) => entry.id === botId);
      return bot === undefined
        ? null
        : [
            bot.updatedAt,
            bot.archivedAt,
            bot.activity,
            bot.activeThreadsCount,
            bot.unreadCount,
            bot.pendingApprovalsCount,
            bot.pendingQuestionsCount,
          ].join("|");
    }).pipe(Atom.withLabel(`environment-data:bots:live-signature:${key}`));
  });
  const perBotRefreshTrigger = Atom.family((key: string) => {
    const { environmentId, botId, revision } = JSON.parse(key) as {
      readonly environmentId: EnvironmentId;
      readonly botId: BotId;
      readonly revision: keyof typeof revisionAtoms;
    };
    const revisionAtom = revisionAtoms[revision](environmentId);
    const signature = botLiveSignatureAtom(JSON.stringify({ environmentId, botId }));
    return Atom.make((get) => `${get(revisionAtom)}#${get(signature) ?? ""}`).pipe(
      Atom.withLabel(`environment-data:bots:refresh:${key}`),
    );
  });
  const perBotTrigger =
    (revision: keyof typeof revisionAtoms) =>
    (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly botId: BotId };
    }) =>
      perBotRefreshTrigger(
        JSON.stringify({
          environmentId: target.environmentId,
          botId: target.input.botId,
          revision,
        }),
      );

  const emptyOverviewAtom = Atom.make<BotEnvironmentOverview>(EMPTY_BOT_ENVIRONMENT_OVERVIEW).pipe(
    Atom.withLabel("environment-data:bots:overview:empty"),
  );
  const overviewAtom = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as {
      readonly environmentId: EnvironmentId;
      readonly input: BotListInput;
    };
    const summaries = summariesAtom(JSON.stringify({ environmentId, input }));
    return Atom.make<BotEnvironmentOverview>((get) => summarizeBotEnvironment(get(summaries))).pipe(
      Atom.withLabel(`environment-data:bots:overview:${key}`),
    );
  });

  const emptyMainThreadIdsAtom = Atom.make<ReadonlySet<ThreadId>>(EMPTY_MAIN_THREAD_IDS).pipe(
    Atom.withLabel("environment-data:bots:main-thread-ids:empty"),
  );
  const botMainThreadIdsAtom = Atom.family((environmentId: EnvironmentId | null) => {
    if (environmentId === null) return emptyMainThreadIdsAtom;
    const overview = overviewAtom(JSON.stringify({ environmentId, input: ALL_BOTS_LIVE_INPUT }));
    return Atom.make<ReadonlySet<ThreadId>>((get) => get(overview).mainThreadIds).pipe(
      Atom.withLabel(`environment-data:bots:main-thread-ids:${environmentId}`),
    );
  });

  const list = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:list",
    tag: WS_METHODS.botsList,
    refreshTrigger: ({ environmentId }) => botsRevisionAtom(environmentId),
  });

  const get = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:get",
    tag: WS_METHODS.botsGet,
    refreshTrigger: perBotTrigger("bots"),
  });

  const inboxList = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:inbox:list",
    tag: WS_METHODS.botsInboxList,
    refreshTrigger: perBotTrigger("inbox"),
  });

  const threadsList = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:threads:list",
    tag: WS_METHODS.botsThreadsList,
    refreshTrigger: perBotTrigger("threads"),
  });

  const memoryList = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:memory:list",
    tag: WS_METHODS.botsMemoryList,
    refreshTrigger: perBotTrigger("memory"),
  });

  const memoryRead = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:memory:read",
    tag: WS_METHODS.botsMemoryRead,
    refreshTrigger: perBotTrigger("memory"),
  });

  const playbooksList = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:playbooks:list",
    tag: WS_METHODS.botsPlaybooksList,
    refreshTrigger: perBotTrigger("playbooks"),
  });

  const routinesList = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:routines:list",
    tag: WS_METHODS.botsRoutinesList,
    refreshTrigger: perBotTrigger("routines"),
  });

  const handoffsList = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:handoffs:list",
    tag: WS_METHODS.botsHandoffsList,
    refreshTrigger: perBotTrigger("handoffs"),
  });

  const connectedAppsCatalog = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:connected-apps:catalog",
    tag: WS_METHODS.botsConnectedAppsCatalog,
    refreshTrigger: ({ environmentId }) => connectedAppsRevisionAtom(environmentId),
  });

  const connectedAppsSetupRecipe = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:connected-apps:setup-recipe",
    tag: WS_METHODS.botsConnectedAppsSetupRecipe,
    refreshTrigger: ({ environmentId }) => connectedAppsRevisionAtom(environmentId),
  });

  const settingsGet = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:settings:get",
    tag: WS_METHODS.botsSettingsGet,
    refreshTrigger: ({ environmentId }) => settingsRevisionAtom(environmentId),
  });

  const create = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:create",
    tag: WS_METHODS.botsCreate,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, threadsRevisionAtom]),
  });

  const update = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:update",
    tag: WS_METHODS.botsUpdate,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, memoryRevisionAtom]),
  });

  const archive = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:archive",
    tag: WS_METHODS.botsUpdate,
    execute: (input: { readonly botId: BotId }) =>
      requestGuarded(WS_METHODS.botsUpdate, { botId: input.botId, archived: true }),
    onSuccess: ({ environmentId }, registry) => bump(registry, botsRevisionAtom(environmentId)),
  });

  const restore = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:restore",
    tag: WS_METHODS.botsUpdate,
    execute: (input: { readonly botId: BotId }) =>
      requestGuarded(WS_METHODS.botsUpdate, { botId: input.botId, archived: false }),
    onSuccess: ({ environmentId }, registry) => bump(registry, botsRevisionAtom(environmentId)),
  });

  const deleteBot = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:delete",
    tag: WS_METHODS.botsDelete,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [
        botsRevisionAtom,
        inboxRevisionAtom,
        threadsRevisionAtom,
        routinesRevisionAtom,
        handoffsRevisionAtom,
      ]),
  });

  const ensureMainThread = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:ensure-main-thread",
    tag: WS_METHODS.botsEnsureMainThread,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.botId]),
    },
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, threadsRevisionAtom]),
  });

  const inboxRespond = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:inbox:respond",
    tag: WS_METHODS.botsInboxRespond,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, inboxRevisionAtom]),
  });

  const inboxDismiss = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:inbox:dismiss",
    tag: WS_METHODS.botsInboxDismiss,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, inboxRevisionAtom]),
  });

  const threadsLaunch = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:threads:launch",
    tag: WS_METHODS.botsThreadsLaunch,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, threadsRevisionAtom]),
  });

  const memoryWrite = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:memory:write",
    tag: WS_METHODS.botsMemoryWrite,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, memoryRevisionAtom]),
  });

  const memoryDelete = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:memory:delete",
    tag: WS_METHODS.botsMemoryDelete,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [botsRevisionAtom, memoryRevisionAtom]),
  });

  const playbooksSave = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:playbooks:save",
    tag: WS_METHODS.botsPlaybooksSave,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [playbooksRevisionAtom, memoryRevisionAtom]),
  });

  const playbooksDelete = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:playbooks:delete",
    tag: WS_METHODS.botsPlaybooksDelete,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [playbooksRevisionAtom, memoryRevisionAtom]),
  });

  const routinesUpsert = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:routines:upsert",
    tag: WS_METHODS.botsRoutinesUpsert,
    onSuccess: ({ environmentId }, registry) => bump(registry, routinesRevisionAtom(environmentId)),
  });

  const routinesDelete = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:routines:delete",
    tag: WS_METHODS.botsRoutinesDelete,
    onSuccess: ({ environmentId }, registry) => bump(registry, routinesRevisionAtom(environmentId)),
  });

  const routinesRunTest = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:routines:run-test",
    tag: WS_METHODS.botsRoutinesRunTest,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [routinesRevisionAtom, threadsRevisionAtom]),
  });

  const handoffsCreate = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:handoffs:create",
    tag: WS_METHODS.botsHandoffsCreate,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [handoffsRevisionAtom, threadsRevisionAtom]),
  });

  const handoffsCancel = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:handoffs:cancel",
    tag: WS_METHODS.botsHandoffsCancel,
    onSuccess: ({ environmentId }, registry) => bump(registry, handoffsRevisionAtom(environmentId)),
  });

  const connectedAppsConfigure = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:connected-apps:configure",
    tag: WS_METHODS.botsConnectedAppsConfigure,
    onSuccess: ({ environmentId }, registry) =>
      bumpAll(registry, environmentId, [connectedAppsRevisionAtom, botsRevisionAtom]),
  });

  const settingsUpdate = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bots:settings:update",
    tag: WS_METHODS.botsSettingsUpdate,
    onSuccess: ({ environmentId }, registry) => bump(registry, settingsRevisionAtom(environmentId)),
  });

  return {
    live,
    subscribePermissionAtom: subscribePermissions.permissionAtom,
    subscribeRequiredScopes: subscribePermissions.requiredScopes,
    botsEnabledAtom,
    summariesPendingAtom: (environmentId: EnvironmentId | null) =>
      environmentId === null ? disabledAtom : summariesPendingAtom(environmentId),
    summariesAtom: (
      environmentId: EnvironmentId | null,
      input: BotListInput = DEFAULT_BOT_LIST_INPUT,
    ) =>
      environmentId === null
        ? emptySummariesAtom
        : summariesAtom(JSON.stringify({ environmentId, input })),
    overviewAtom: (
      environmentId: EnvironmentId | null,
      input: BotListInput = DEFAULT_BOT_LIST_INPUT,
    ) =>
      environmentId === null
        ? emptyOverviewAtom
        : overviewAtom(JSON.stringify({ environmentId, input })),
    botMainThreadIdsAtom,
    list,
    get,
    inboxList,
    threadsList,
    memoryList,
    memoryRead,
    playbooksList,
    routinesList,
    handoffsList,
    connectedAppsCatalog,
    connectedAppsSetupRecipe,
    settingsGet,
    create,
    update,
    archive,
    restore,
    delete: deleteBot,
    ensureMainThread,
    inboxRespond,
    inboxDismiss,
    threadsLaunch,
    memoryWrite,
    memoryDelete,
    playbooksSave,
    playbooksDelete,
    routinesUpsert,
    routinesDelete,
    routinesRunTest,
    handoffsCreate,
    handoffsCancel,
    connectedAppsConfigure,
    settingsUpdate,
    refresh: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
      bumpAll(registry, environmentId, [
        botsRevisionAtom,
        inboxRevisionAtom,
        threadsRevisionAtom,
        memoryRevisionAtom,
        playbooksRevisionAtom,
        routinesRevisionAtom,
        handoffsRevisionAtom,
        connectedAppsRevisionAtom,
        settingsRevisionAtom,
      ]),
  };
}

export type BotEnvironmentAtoms<R = never, E = never> = ReturnType<
  typeof createBotEnvironmentAtoms<R, E>
>;
