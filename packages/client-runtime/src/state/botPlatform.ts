import {
  BOT_PLATFORM_WS_METHODS,
  type BotId,
  type BotMemoryFact,
  type BotMemoryKind,
  type BotMemoryScope,
  type BotMemoryState,
  type BotMemoryTier,
  type BotMcpBotSwitch,
  type BotMcpConnection,
  type BotPlatformPushEvent,
  type BotProfile,
  type BotSection,
  type BotSignInCard,
  type EnvironmentId,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentUnaryRpcTag } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

type BotPlatformTopic = BotPlatformPushEvent["type"];

interface BotPlatformPushRevisions {
  readonly botsChanged: number;
  readonly memoryChanged: number;
  readonly connectionsChanged: number;
  readonly signInCardChanged: number;
  readonly cockpitChanged: number;
  readonly decisionsChanged: number;
  readonly loopsChanged: number;
}

const EMPTY_PUSH_REVISIONS: BotPlatformPushRevisions = {
  botsChanged: 0,
  memoryChanged: 0,
  connectionsChanged: 0,
  signInCardChanged: 0,
  cockpitChanged: 0,
  decisionsChanged: 0,
  loopsChanged: 0,
};

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

type RosterBot = BotProfile & { readonly sortOrder?: number };
type RosterSection = BotSection & { readonly collapsed?: boolean };

export interface BotRosterSectionView<Section extends RosterSection, Bot extends RosterBot> {
  readonly section: Section;
  readonly bots: ReadonlyArray<Bot>;
}

export interface BotRosterView<Section extends RosterSection, Bot extends RosterBot> {
  readonly pinnedBots: ReadonlyArray<Bot>;
  readonly groupedSections: ReadonlyArray<BotRosterSectionView<Section, Bot>>;
  readonly ungroupedBots: ReadonlyArray<Bot>;
}

const compareRosterBots = (left: RosterBot, right: RosterBot) => {
  const sortOrder =
    (left.sortOrder ?? Number.MAX_SAFE_INTEGER) - (right.sortOrder ?? Number.MAX_SAFE_INTEGER);
  if (sortOrder !== 0) return sortOrder;
  if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1;
  const name = compareText(left.name, right.name);
  return name !== 0 ? name : compareText(left.id, right.id);
};

const compareSections = (left: RosterSection, right: RosterSection) => {
  const sortOrder = left.sortOrder - right.sortOrder;
  if (sortOrder !== 0) return sortOrder;
  const name = compareText(left.name, right.name);
  return name !== 0 ? name : compareText(left.id, right.id);
};

export function buildBotRosterView<Bot extends RosterBot, Section extends RosterSection>({
  bots,
  sections,
}: {
  readonly bots: ReadonlyArray<Bot>;
  readonly sections: ReadonlyArray<Section>;
}): BotRosterView<Section, Bot> {
  const visibleBots = bots.filter((bot) => bot.deletedAt === null);
  const pinnedBots = visibleBots.filter((bot) => bot.pinnedAt !== null).sort(compareRosterBots);
  const unpinnedBots = visibleBots.filter((bot) => bot.pinnedAt === null);
  const botsBySection = new Map<string, Array<Bot>>();
  for (const bot of unpinnedBots) {
    if (bot.sectionId === null) continue;
    const bucket = botsBySection.get(bot.sectionId) ?? [];
    bucket.push(bot);
    botsBySection.set(bot.sectionId, bucket);
  }
  const groupedSections = sections
    .slice()
    .sort(compareSections)
    .map((section) => ({
      section,
      bots: (botsBySection.get(section.id) ?? []).sort(compareRosterBots),
    }));
  const sectionIds = new Set(sections.map((section) => section.id));
  const ungroupedBots = unpinnedBots
    .filter((bot) => bot.sectionId === null || !sectionIds.has(bot.sectionId))
    .sort(compareRosterBots);
  return { pinnedBots, groupedSections, ungroupedBots };
}

export function deriveBotAvatarMonogram(name: string): string {
  // Mirrors `providerInstanceInitials`: punctuation separates words, an apostrophe
  // inside a word stays, and a single camel-case word splits at its humps.
  const toWords = (text: string) =>
    text
      .split(/\s+/u)
      .map((word) => word.replace(/^['’]+|['’]+$/gu, ""))
      .filter(Boolean);
  let words = toWords(
    name
      .normalize("NFKC")
      .trim()
      .replace(/[^\p{L}\p{N}\s'’]+/gu, " "),
  );
  if (words.length === 1) words = toWords(words[0]!.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));
  if (words.length === 0) return "?";
  if (words.length === 1) return Array.from(words[0]!).slice(0, 2).join("").toUpperCase();
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? "")
    .join("");
}

export interface BotMemoryFactFilter {
  readonly scope?: BotMemoryScope;
  readonly kind?: BotMemoryKind;
  readonly status?: BotMemoryState;
  readonly state?: BotMemoryState;
  readonly tier?: BotMemoryTier;
  readonly botId?: BotId | null;
  readonly search?: string;
  readonly query?: string;
}

export interface BotMemoryFactCounts {
  readonly active: number;
  readonly paused: number;
  readonly forgotten: number;
}

export interface BotMemoryFactsView<Fact extends BotMemoryFact> {
  readonly facts: ReadonlyArray<Fact>;
  readonly counts: BotMemoryFactCounts;
}

export function filterBotMemoryFacts<Fact extends BotMemoryFact>(
  facts: ReadonlyArray<Fact>,
  filter: BotMemoryFactFilter = {},
): BotMemoryFactsView<Fact> {
  const searchText = (filter.search ?? filter.query)?.trim().toLowerCase() ?? "";
  const matchesNonStatusFilters = (fact: Fact) => {
    if (filter.scope !== undefined && fact.scope !== filter.scope) return false;
    if (filter.kind !== undefined && fact.kind !== filter.kind) return false;
    if (filter.tier !== undefined && fact.tier !== filter.tier) return false;
    if (filter.botId !== undefined && fact.botId !== filter.botId) return false;
    return searchText.length === 0 || fact.text.toLowerCase().includes(searchText);
  };
  const statusMatches = facts.filter(matchesNonStatusFilters);
  const counts = { active: 0, paused: 0, forgotten: 0 };
  for (const fact of statusMatches) counts[fact.state] += 1;
  const status = filter.status ?? filter.state;
  return {
    facts:
      status === undefined ? statusMatches : statusMatches.filter((fact) => fact.state === status),
    counts,
  };
}

export interface BotConnectionRow<Connection extends BotMcpConnection> {
  readonly connection: Connection;
  readonly enabled: boolean;
  readonly needsSignIn: boolean;
  readonly expired: boolean;
}

export function buildBotConnectionRows<Connection extends BotMcpConnection>({
  connections,
  switches,
  botId,
}: {
  readonly connections: ReadonlyArray<Connection>;
  readonly switches: ReadonlyArray<BotMcpBotSwitch>;
  readonly botId: BotId;
}): ReadonlyArray<BotConnectionRow<Connection>> {
  const switchesByConnection = new Map(
    switches
      .filter((botSwitch) => botSwitch.botId === botId)
      .map((botSwitch) => [botSwitch.connectionId, botSwitch] as const),
  );
  return connections.map((connection) => ({
    connection,
    enabled: switchesByConnection.get(connection.id)?.enabled ?? false,
    needsSignIn: connection.state === "needs_sign_in",
    expired: connection.state === "sign_in_expired",
  }));
}

export interface BotSignInCardWindow {
  readonly actionable: boolean;
  readonly remainingSeconds: number;
  readonly expired: boolean;
}

export function describeSignInCardWindow(card: BotSignInCard, nowMs: number): BotSignInCardWindow {
  const expiresAtMs = Date.parse(card.expiresAt);
  const remainingSeconds = Number.isFinite(expiresAtMs)
    ? Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000))
    : 0;
  const expired = card.state === "expired" || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs;
  return {
    actionable: card.state === "waiting" && !expired,
    remainingSeconds,
    expired,
  };
}

/**
 * Whether a server runs the bot platform: null until its config loads. Gate every bot query on
 * `true`, since each one also opens the `botPlatform.subscribe` stream an older server lacks.
 */
export function botPlatformSupport(config: ServerConfig | null): boolean | null {
  return config === null ? null : config.environment.capabilities.botPlatform === true;
}

/**
 * The waiting cards a bot's chat should show: this thread's and threadless ones, newest per
 * service. `cards` comes from `signInList({ botId })`, which is already newest first.
 */
export function selectLiveBotSignInCards<Card extends BotSignInCard>(
  cards: ReadonlyArray<Card>,
  threadId: ThreadId,
): ReadonlyArray<Card> {
  const seen = new Set<string>();
  return cards.filter((card) => {
    if (card.state !== "waiting") return false;
    if (card.threadId !== null && card.threadId !== threadId) return false;
    if (seen.has(card.connectionId)) return false;
    seen.add(card.connectionId);
    return true;
  });
}

export function createBotPlatformEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const pushRevisions = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-stream:bot-platform",
    tag: BOT_PLATFORM_WS_METHODS.subscribe,
    transform: (stream) =>
      stream.pipe(
        Stream.scan(
          (): BotPlatformPushRevisions => EMPTY_PUSH_REVISIONS,
          (counts, event): BotPlatformPushRevisions => ({
            ...counts,
            [event.type]: counts[event.type] + 1,
          }),
        ),
        Stream.drop(1),
      ),
  });

  const revisionKey = (environmentId: EnvironmentId, topic: BotPlatformTopic) =>
    JSON.stringify([environmentId, topic]);
  const localRevisionAtoms = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.withLabel(`bot-platform:local-revision:${key}`)),
  );
  const localRevisionsByRegistry = new WeakMap<AtomRegistry.AtomRegistry, Map<string, number>>();
  const bumpTopics = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    topics: ReadonlyArray<BotPlatformTopic>,
  ) =>
    Effect.sync(() => {
      let revisions = localRevisionsByRegistry.get(registry);
      if (revisions === undefined) {
        revisions = new Map();
        localRevisionsByRegistry.set(registry, revisions);
      }
      for (const topic of topics) {
        const key = revisionKey(environmentId, topic);
        const next = (revisions.get(key) ?? 0) + 1;
        revisions.set(key, next);
        registry.set(localRevisionAtoms(key), next);
      }
    });

  const topicRefreshTrigger =
    (topics: ReadonlyArray<BotPlatformTopic>) =>
    ({ environmentId }: { readonly environmentId: EnvironmentId; readonly input: unknown }) =>
      Atom.make((get) => {
        const pushed = AsyncResult.getOrElse(
          get(pushRevisions({ environmentId, input: {} })),
          () => undefined,
        );
        return topics
          .map((topic) => {
            const key = revisionKey(environmentId, topic);
            const atomRevision = get(localRevisionAtoms(key));
            const local = Math.max(
              atomRevision,
              localRevisionsByRegistry.get(get.registry)?.get(key) ?? 0,
            );
            return `${topic}:${local}:${pushed?.[topic] ?? 0}`;
          })
          .join("|");
      });

  const refreshTriggers = {
    botsChanged: topicRefreshTrigger(["botsChanged"]),
    memoryChanged: topicRefreshTrigger(["memoryChanged"]),
    connectionsChanged: topicRefreshTrigger(["connectionsChanged"]),
    signInCardChanged: topicRefreshTrigger(["signInCardChanged"]),
    cockpitChanged: topicRefreshTrigger(["cockpitChanged"]),
    decisionsChanged: topicRefreshTrigger(["decisionsChanged"]),
    loopsChanged: topicRefreshTrigger(["loopsChanged"]),
    connectionsOrSignInCardChanged: topicRefreshTrigger([
      "connectionsChanged",
      "signInCardChanged",
    ]),
  } as const;

  const query = <TTag extends EnvironmentUnaryRpcTag>(
    label: string,
    tag: TTag,
    refreshTrigger: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: unknown;
    }) => Atom.Atom<unknown>,
  ) =>
    createEnvironmentRpcQueryAtomFamily(runtime, {
      label,
      tag,
      refreshTrigger,
    });

  const command = <TTag extends EnvironmentUnaryRpcTag>(
    label: string,
    tag: TTag,
    topics: ReadonlyArray<BotPlatformTopic>,
  ) =>
    createEnvironmentRpcCommand(runtime, {
      label,
      tag,
      onSuccess: ({ environmentId }, registry) => bumpTopics(registry, environmentId, topics),
    });

  return {
    pushRevisions,
    refreshTriggers,
    botsList: query(
      "environment-data:bot-platform:bots:list",
      BOT_PLATFORM_WS_METHODS.botsList,
      refreshTriggers.botsChanged,
    ),
    sectionsList: query(
      "environment-data:bot-platform:sections:list",
      BOT_PLATFORM_WS_METHODS.sectionsList,
      refreshTriggers.botsChanged,
    ),
    projectBindingsList: query(
      "environment-data:bot-platform:project-bindings:list",
      BOT_PLATFORM_WS_METHODS.projectBindingsList,
      refreshTriggers.botsChanged,
    ),
    sessionsGetMainConversation: query(
      "environment-data:bot-platform:sessions:main-conversation",
      BOT_PLATFORM_WS_METHODS.sessionsGetMainConversation,
      refreshTriggers.botsChanged,
    ),
    sessionsList: query(
      "environment-data:bot-platform:sessions:list",
      BOT_PLATFORM_WS_METHODS.sessionsList,
      refreshTriggers.botsChanged,
    ),
    sessionsSearchHistory: query(
      "environment-data:bot-platform:sessions:search-history",
      BOT_PLATFORM_WS_METHODS.sessionsSearchHistory,
      refreshTriggers.botsChanged,
    ),
    memoryList: query(
      "environment-data:bot-platform:memory:list",
      BOT_PLATFORM_WS_METHODS.memoryList,
      refreshTriggers.memoryChanged,
    ),
    memoryRecall: query(
      "environment-data:bot-platform:memory:recall",
      BOT_PLATFORM_WS_METHODS.memoryRecall,
      refreshTriggers.memoryChanged,
    ),
    memoryGetReviewSettings: query(
      "environment-data:bot-platform:memory:review-settings",
      BOT_PLATFORM_WS_METHODS.memoryGetReviewSettings,
      refreshTriggers.memoryChanged,
    ),
    connectionsList: query(
      "environment-data:bot-platform:connections:list",
      BOT_PLATFORM_WS_METHODS.connectionsList,
      refreshTriggers.connectionsOrSignInCardChanged,
    ),
    signInList: query(
      "environment-data:bot-platform:sign-in:list",
      BOT_PLATFORM_WS_METHODS.signInList,
      refreshTriggers.signInCardChanged,
    ),
    cockpitRead: query(
      "environment-data:bot-platform:cockpit:read",
      BOT_PLATFORM_WS_METHODS.cockpitRead,
      refreshTriggers.cockpitChanged,
    ),
    stateList: query(
      "environment-data:bot-platform:state:list",
      BOT_PLATFORM_WS_METHODS.stateList,
      refreshTriggers.cockpitChanged,
    ),
    decisionsList: query(
      "environment-data:bot-platform:decisions:list",
      BOT_PLATFORM_WS_METHODS.decisionsList,
      refreshTriggers.decisionsChanged,
    ),
    autonomyGetPolicy: query(
      "environment-data:bot-platform:autonomy:get-policy",
      BOT_PLATFORM_WS_METHODS.autonomyGetPolicy,
      refreshTriggers.decisionsChanged,
    ),
    triggersList: query(
      "environment-data:bot-platform:triggers:list",
      BOT_PLATFORM_WS_METHODS.triggersList,
      refreshTriggers.loopsChanged,
    ),
    workersList: query(
      "environment-data:bot-platform:workers:list",
      BOT_PLATFORM_WS_METHODS.workersList,
      refreshTriggers.loopsChanged,
    ),
    loopRunsList: query(
      "environment-data:bot-platform:loop-runs:list",
      BOT_PLATFORM_WS_METHODS.loopRunsList,
      refreshTriggers.loopsChanged,
    ),
    usageList: query(
      "environment-data:bot-platform:usage:list",
      BOT_PLATFORM_WS_METHODS.usageList,
      topicRefreshTrigger([]),
    ),
    usageSummary: query(
      "environment-data:bot-platform:usage:summary",
      BOT_PLATFORM_WS_METHODS.usageSummary,
      topicRefreshTrigger([]),
    ),

    botsCreate: command(
      "environment-command:bot-platform:bots:create",
      BOT_PLATFORM_WS_METHODS.botsCreate,
      ["botsChanged"],
    ),
    botsUpdate: command(
      "environment-command:bot-platform:bots:update",
      BOT_PLATFORM_WS_METHODS.botsUpdate,
      ["botsChanged"],
    ),
    botsDelete: command(
      "environment-command:bot-platform:bots:delete",
      BOT_PLATFORM_WS_METHODS.botsDelete,
      ["botsChanged"],
    ),
    botsSetRosterPrefs: command(
      "environment-command:bot-platform:bots:set-roster-prefs",
      BOT_PLATFORM_WS_METHODS.botsSetRosterPrefs,
      ["botsChanged"],
    ),
    botsSetPrimary: command(
      "environment-command:bot-platform:bots:set-primary",
      BOT_PLATFORM_WS_METHODS.botsSetPrimary,
      ["botsChanged"],
    ),
    sectionsCreate: command(
      "environment-command:bot-platform:sections:create",
      BOT_PLATFORM_WS_METHODS.sectionsCreate,
      ["botsChanged"],
    ),
    sectionsUpdate: command(
      "environment-command:bot-platform:sections:update",
      BOT_PLATFORM_WS_METHODS.sectionsUpdate,
      ["botsChanged"],
    ),
    sectionsDelete: command(
      "environment-command:bot-platform:sections:delete",
      BOT_PLATFORM_WS_METHODS.sectionsDelete,
      ["botsChanged"],
    ),
    projectBindingsSet: command(
      "environment-command:bot-platform:project-bindings:set",
      BOT_PLATFORM_WS_METHODS.projectBindingsSet,
      ["botsChanged"],
    ),
    sessionsStartNewSession: command(
      "environment-command:bot-platform:sessions:start-new-session",
      BOT_PLATFORM_WS_METHODS.sessionsStartNewSession,
      ["botsChanged"],
    ),
    memoryCreate: command(
      "environment-command:bot-platform:memory:create",
      BOT_PLATFORM_WS_METHODS.memoryCreate,
      ["memoryChanged"],
    ),
    memoryUpdate: command(
      "environment-command:bot-platform:memory:update",
      BOT_PLATFORM_WS_METHODS.memoryUpdate,
      ["memoryChanged"],
    ),
    memoryPause: command(
      "environment-command:bot-platform:memory:pause",
      BOT_PLATFORM_WS_METHODS.memoryPause,
      ["memoryChanged"],
    ),
    memoryRestore: command(
      "environment-command:bot-platform:memory:restore",
      BOT_PLATFORM_WS_METHODS.memoryRestore,
      ["memoryChanged"],
    ),
    memoryForget: command(
      "environment-command:bot-platform:memory:forget",
      BOT_PLATFORM_WS_METHODS.memoryForget,
      ["memoryChanged"],
    ),
    memorySetReviewSettings: command(
      "environment-command:bot-platform:memory:set-review-settings",
      BOT_PLATFORM_WS_METHODS.memorySetReviewSettings,
      ["memoryChanged"],
    ),
    connectionsAdd: command(
      "environment-command:bot-platform:connections:add",
      BOT_PLATFORM_WS_METHODS.connectionsAdd,
      ["connectionsChanged"],
    ),
    connectionsRefresh: command(
      "environment-command:bot-platform:connections:refresh",
      BOT_PLATFORM_WS_METHODS.connectionsRefresh,
      ["connectionsChanged"],
    ),
    connectionsRemove: command(
      "environment-command:bot-platform:connections:remove",
      BOT_PLATFORM_WS_METHODS.connectionsRemove,
      ["connectionsChanged"],
    ),
    connectionsSetBotSwitch: command(
      "environment-command:bot-platform:connections:set-bot-switch",
      BOT_PLATFORM_WS_METHODS.connectionsSetBotSwitch,
      ["connectionsChanged"],
    ),
    signInStart: command(
      "environment-command:bot-platform:sign-in:start",
      BOT_PLATFORM_WS_METHODS.signInStart,
      ["signInCardChanged"],
    ),
    signInOpen: command(
      "environment-command:bot-platform:sign-in:open",
      BOT_PLATFORM_WS_METHODS.signInOpen,
      ["signInCardChanged"],
    ),
    signInFinish: command(
      "environment-command:bot-platform:sign-in:finish",
      BOT_PLATFORM_WS_METHODS.signInFinish,
      ["signInCardChanged", "connectionsChanged"],
    ),
    signInCancel: command(
      "environment-command:bot-platform:sign-in:cancel",
      BOT_PLATFORM_WS_METHODS.signInCancel,
      ["signInCardChanged"],
    ),
    signInRestart: command(
      "environment-command:bot-platform:sign-in:restart",
      BOT_PLATFORM_WS_METHODS.signInRestart,
      ["signInCardChanged"],
    ),
    botsMarkRead: command(
      "environment-command:bot-platform:bots:mark-read",
      BOT_PLATFORM_WS_METHODS.botsMarkRead,
      ["botsChanged"],
    ),
    stateSet: command(
      "environment-command:bot-platform:state:set",
      BOT_PLATFORM_WS_METHODS.stateSet,
      ["cockpitChanged"],
    ),
    stateDelete: command(
      "environment-command:bot-platform:state:delete",
      BOT_PLATFORM_WS_METHODS.stateDelete,
      ["cockpitChanged"],
    ),
    decisionsResolve: command(
      "environment-command:bot-platform:decisions:resolve",
      BOT_PLATFORM_WS_METHODS.decisionsResolve,
      ["decisionsChanged", "botsChanged"],
    ),
    autonomySetPolicy: command(
      "environment-command:bot-platform:autonomy:set-policy",
      BOT_PLATFORM_WS_METHODS.autonomySetPolicy,
      ["decisionsChanged"],
    ),
    triggersCreate: command(
      "environment-command:bot-platform:triggers:create",
      BOT_PLATFORM_WS_METHODS.triggersCreate,
      ["loopsChanged"],
    ),
    triggersUpdate: command(
      "environment-command:bot-platform:triggers:update",
      BOT_PLATFORM_WS_METHODS.triggersUpdate,
      ["loopsChanged"],
    ),
    triggersDelete: command(
      "environment-command:bot-platform:triggers:delete",
      BOT_PLATFORM_WS_METHODS.triggersDelete,
      ["loopsChanged"],
    ),
    triggersRunNow: command(
      "environment-command:bot-platform:triggers:run-now",
      BOT_PLATFORM_WS_METHODS.triggersRunNow,
      ["loopsChanged"],
    ),
    usageRecord: command(
      "environment-command:bot-platform:usage:record",
      BOT_PLATFORM_WS_METHODS.usageRecord,
      [],
    ),
  };
}
