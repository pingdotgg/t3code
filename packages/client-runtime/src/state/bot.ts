import {
  botThreadId,
  isCompactionCommandMessage,
  type BotEmotionLabel,
  type BotPeerWorkSnapshot,
  type BotSyncStatus,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type RunId,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { botMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { resolveComposerDispatchMode, type ComposerDispatchMode } from "./composerDispatch.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { arrayElementsEqual } from "./entities.ts";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "./models.ts";
import { resolveActiveThreadRun, threadCanSteer } from "./threadWorkflows.ts";

// The bot's conversation never ends, so only the tail is read; the active turn is always there.
export const BOT_ACTIVITY_TURN_ITEM_TAIL = 40;

export type BotTurnItemRow = {
  readonly item:
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
        "id" | "type" | "inputIntent"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
        "id" | "type" | "text"
      >
    | Pick<Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }>, "id" | "type" | "text">
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "proposed_plan" }>,
        "id" | "type" | "markdown"
      >
    | Pick<Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>, "id" | "type">
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
        "id" | "type" | "status" | "toolName" | "output"
      >
    | {
        readonly id: string;
        readonly type: Exclude<
          OrchestrationV2TurnItem["type"],
          | "user_message"
          | "assistant_message"
          | "reasoning"
          | "proposed_plan"
          | "notification"
          | "dynamic_tool"
        >;
      };
};

export interface BotTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Set when automatic failover redirected the chosen machine to its paired active primary. */
  readonly failoverFrom?: EnvironmentId;
}

function findPairedActivePrimary(input: {
  readonly anchorId: EnvironmentId;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly botOf: (environmentId: EnvironmentId) => ServerConfig["bot"];
  readonly isConnectedOf?: (environmentId: EnvironmentId) => boolean;
  readonly botSyncStatusOf?: (environmentId: EnvironmentId) => BotSyncStatus | null;
}): BotTarget | null {
  if (!input.botSyncStatusOf) return null;
  const anchorStatus = input.botSyncStatusOf(input.anchorId);
  const pairMembers = new Set<EnvironmentId>([input.anchorId]);
  let hasEnabledPair = false;

  if (anchorStatus?.enabled && anchorStatus.peerEnvironmentId !== null) {
    hasEnabledPair = true;
    pairMembers.add(anchorStatus.peerEnvironmentId);
  }
  for (const candidateId of input.environmentIds) {
    const status = input.botSyncStatusOf(candidateId);
    if (status?.enabled && status.peerEnvironmentId === input.anchorId) {
      hasEnabledPair = true;
      pairMembers.add(candidateId);
    }
  }
  if (!hasEnabledPair) return null;

  const connectedPrimaries: Array<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly epoch: number;
    readonly preferred: boolean;
    readonly isAnchor: boolean;
  }> = [];

  for (const memberId of pairMembers) {
    if (!input.environmentIds.includes(memberId)) continue;
    if (input.isConnectedOf && !input.isConnectedOf(memberId)) continue;
    const bot = input.botOf(memberId);
    if (bot === undefined) continue;
    const status = input.botSyncStatusOf(memberId);
    if (!status?.enabled || status.role !== "primary") continue;
    connectedPrimaries.push({
      environmentId: memberId,
      threadId: bot.threadId,
      epoch: status.epoch,
      preferred: status.preferredPrimaryId === memberId,
      isAnchor: memberId === input.anchorId,
    });
  }

  if (connectedPrimaries.length === 0) return null;
  connectedPrimaries.sort((left, right) => {
    if (left.epoch !== right.epoch) return right.epoch - left.epoch;
    if (left.preferred !== right.preferred) return left.preferred ? -1 : 1;
    if (left.isAnchor !== right.isAnchor) return left.isAnchor ? -1 : 1;
    return left.environmentId.localeCompare(right.environmentId);
  });
  const winner = connectedPrimaries[0]!;
  return winner.environmentId === input.anchorId
    ? { environmentId: winner.environmentId, threadId: winner.threadId }
    : {
        environmentId: winner.environmentId,
        threadId: winner.threadId,
        failoverFrom: input.anchorId,
      };
}

/** The chosen environment's bot (following active failover primary when paired), else the primary environment's, else the first known one's. */
export function resolveBotTarget(input: {
  readonly chosenEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly botOf: (environmentId: EnvironmentId) => ServerConfig["bot"];
  readonly isConnectedOf?: (environmentId: EnvironmentId) => boolean;
  readonly botSyncStatusOf?: (environmentId: EnvironmentId) => BotSyncStatus | null;
}): BotTarget | null {
  if (
    input.chosenEnvironmentId !== null &&
    input.environmentIds.includes(input.chosenEnvironmentId)
  ) {
    const failoverTarget = findPairedActivePrimary({
      anchorId: input.chosenEnvironmentId,
      environmentIds: input.environmentIds,
      botOf: input.botOf,
      ...(input.isConnectedOf ? { isConnectedOf: input.isConnectedOf } : {}),
      ...(input.botSyncStatusOf ? { botSyncStatusOf: input.botSyncStatusOf } : {}),
    });
    if (failoverTarget !== null) return failoverTarget;
  }

  const candidates = [
    input.chosenEnvironmentId,
    input.primaryEnvironmentId,
    ...input.environmentIds,
  ];
  for (const environmentId of candidates) {
    if (environmentId === null || !input.environmentIds.includes(environmentId)) continue;
    const bot = input.botOf(environmentId);
    if (bot !== undefined) {
      const failoverTarget = findPairedActivePrimary({
        anchorId: environmentId,
        environmentIds: input.environmentIds,
        botOf: input.botOf,
        ...(input.isConnectedOf ? { isConnectedOf: input.isConnectedOf } : {}),
        ...(input.botSyncStatusOf ? { botSyncStatusOf: input.botSyncStatusOf } : {}),
      });
      return failoverTarget ?? { environmentId, threadId: bot.threadId };
    }
  }
  return null;
}

/** Which machine's bot this device shows, following `botEnvironmentId` and automatic failover primary shifts. */
export function createBotTargetAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "bot"> | null>;
  readonly botEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly connectionStateAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<{ readonly phase: string }, unknown>>;
  readonly botSyncStatusValueAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<BotSyncStatus | null>;
}) {
  let previous: BotTarget | null = null;
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    let primaryEnvironmentId: EnvironmentId | null = null;
    for (const [environmentId, entry] of catalog.entries) {
      if (entry.target._tag === "PrimaryConnectionTarget") primaryEnvironmentId = environmentId;
    }
    const environmentIds = [...enabledEnvironmentIds(catalog)];
    const chosenEnvironmentId = get(input.botEnvironmentIdAtom);
    // Keep bot sync status subscribed for every bot-capable (or chosen) environment so failover flips promptly.
    const statusMap = new Map<EnvironmentId, BotSyncStatus | null>();
    if (input.botSyncStatusValueAtom !== undefined) {
      for (const environmentId of environmentIds) {
        const hasBot = get(input.serverConfigValueAtom(environmentId))?.bot !== undefined;
        if (hasBot || environmentId === chosenEnvironmentId) {
          statusMap.set(environmentId, get(input.botSyncStatusValueAtom(environmentId)));
        }
      }
    }
    const next = resolveBotTarget({
      chosenEnvironmentId,
      primaryEnvironmentId,
      environmentIds,
      botOf: (environmentId) => get(input.serverConfigValueAtom(environmentId))?.bot,
      ...(input.connectionStateAtom === undefined
        ? {}
        : {
            isConnectedOf: (environmentId: EnvironmentId) =>
              AsyncResult.getOrElse(get(input.connectionStateAtom!(environmentId)), () => null)
                ?.phase === "connected",
          }),
      ...(input.botSyncStatusValueAtom === undefined
        ? {}
        : {
            botSyncStatusOf: (environmentId: EnvironmentId) => statusMap.get(environmentId) ?? null,
          }),
    });
    if (
      next?.environmentId !== previous?.environmentId ||
      next?.threadId !== previous?.threadId ||
      next?.failoverFrom !== previous?.failoverFrom
    ) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.withLabel("environment-bot-target"));
}

export interface PairedBotPeer {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Label reported by the peer's BotSync status when the environment is not in the local catalog. */
  readonly peerLabel: string | null;
}

/**
 * The current bot and every peer paired with it through BotSync, checked in both directions so
 * unilateral or rolling-upgrade pairs still resolve both hosts. Current bot always comes first.
 */
export function resolvePairedBotPeers(input: {
  readonly target: BotTarget;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly botOf: (environmentId: EnvironmentId) => ServerConfig["bot"];
  readonly botSyncStatusOf: (environmentId: EnvironmentId) => BotSyncStatus | null;
}): ReadonlyArray<PairedBotPeer> {
  const adjacency = new Map<EnvironmentId, Set<EnvironmentId>>();
  const peerLabels = new Map<EnvironmentId, string | null>();
  const link = (left: EnvironmentId, right: EnvironmentId) => {
    let leftNeighbors = adjacency.get(left);
    if (leftNeighbors === undefined) {
      leftNeighbors = new Set();
      adjacency.set(left, leftNeighbors);
    }
    leftNeighbors.add(right);
    let rightNeighbors = adjacency.get(right);
    if (rightNeighbors === undefined) {
      rightNeighbors = new Set();
      adjacency.set(right, rightNeighbors);
    }
    rightNeighbors.add(left);
  };

  const candidates = new Set<EnvironmentId>([input.target.environmentId, ...input.environmentIds]);
  for (const environmentId of candidates) {
    const status = input.botSyncStatusOf(environmentId);
    if (status?.enabled !== true || status.peerEnvironmentId === null) continue;
    link(environmentId, status.peerEnvironmentId);
    if (status.peerLabel !== null && !peerLabels.has(status.peerEnvironmentId)) {
      peerLabels.set(status.peerEnvironmentId, status.peerLabel);
    }
  }

  const visited = new Set<EnvironmentId>([input.target.environmentId]);
  const queue: EnvironmentId[] = [input.target.environmentId];
  for (const current of queue) {
    for (const neighbor of adjacency.get(current) ?? []) {
      if (visited.has(neighbor)) continue;
      visited.add(neighbor);
      queue.push(neighbor);
    }
  }

  const others = [...visited]
    .filter((id) => id !== input.target.environmentId)
    .sort((left, right) => left.localeCompare(right));

  return [
    {
      environmentId: input.target.environmentId,
      threadId: input.target.threadId,
      peerLabel: null,
    },
    ...others.map((environmentId) => ({
      environmentId,
      threadId: input.botOf(environmentId)?.threadId ?? botThreadId(environmentId),
      peerLabel: peerLabels.get(environmentId) ?? null,
    })),
  ];
}

function samePairedBotPeers(
  left: ReadonlyArray<PairedBotPeer>,
  right: ReadonlyArray<PairedBotPeer>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (peer, index) =>
        peer.environmentId === right[index]?.environmentId &&
        peer.threadId === right[index]?.threadId &&
        peer.peerLabel === right[index]?.peerLabel,
    )
  );
}

/** Reactive paired-bot peer list for a shown bot target, preserving array identity when unchanged. */
export function createPairedBotPeersAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "bot"> | null>;
  readonly botSyncStatusValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<BotSyncStatus | null>;
}) {
  const family = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const target: BotTarget = {
      environmentId: key.slice(0, separator) as EnvironmentId,
      threadId: key.slice(separator + 1) as ThreadId,
    };
    return Atom.make((get): ReadonlyArray<PairedBotPeer> => {
      const environmentIds = [...enabledEnvironmentIds(get(input.catalogValueAtom))];
      const statusMap = new Map<EnvironmentId, BotSyncStatus | null>();
      const subscribedIds = new Set<EnvironmentId>([target.environmentId]);
      for (const environmentId of environmentIds) {
        if (get(input.serverConfigValueAtom(environmentId))?.bot !== undefined) {
          subscribedIds.add(environmentId);
        }
      }
      for (const environmentId of subscribedIds) {
        statusMap.set(environmentId, get(input.botSyncStatusValueAtom(environmentId)));
      }
      const next = resolvePairedBotPeers({
        target,
        environmentIds,
        botOf: (environmentId) => get(input.serverConfigValueAtom(environmentId))?.bot,
        botSyncStatusOf: (environmentId) => statusMap.get(environmentId) ?? null,
      });
      const previous = Option.getOrNull(get.self<ReadonlyArray<PairedBotPeer>>());
      return previous !== null && samePairedBotPeers(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`environment-paired-bot-peers:${target.environmentId}`));
  });

  return (target: BotTarget) => family(`${target.environmentId}\u0000${target.threadId}`);
}

export interface PairedBotPeerDelegations {
  readonly peer: PairedBotPeer;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
}

export interface PairedBotWorkSources {
  readonly peers: ReadonlyArray<PairedBotPeer>;
  readonly botGroupIds: ReadonlySet<string>;
  readonly peerDelegations: ReadonlyArray<PairedBotPeerDelegations>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly peerWorkSnapshots: ReadonlyArray<BotPeerWorkSnapshot>;
}

function sameStringSet<T extends string>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function samePeerWorkSnapshots(
  left: ReadonlyArray<BotPeerWorkSnapshot>,
  right: ReadonlyArray<BotPeerWorkSnapshot>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (snapshot, index) =>
        snapshot.sourceEnvironmentId === right[index]?.sourceEnvironmentId &&
        snapshot.contentHash === right[index]?.contentHash &&
        snapshot.capturedAt === right[index]?.capturedAt,
    )
  );
}

/** Connected environment IDs across the enabled catalog, preserving set identity when unchanged. */
export function createConnectedEnvironmentIdsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<{ readonly phase: string }, unknown>>;
  readonly label?: string;
}) {
  return Atom.make((get): ReadonlySet<EnvironmentId> => {
    const catalog = get(input.catalogValueAtom);
    const connected = new Set<EnvironmentId>();
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      const phase = AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => null,
      )?.phase;
      if (phase === "connected") connected.add(environmentId);
    }
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null && sameStringSet(previous, connected) ? previous : connected;
  }).pipe(Atom.withLabel(input.label ?? "environment-connected-ids"));
}

/** Synced coding/token metadata snapshots stored by any paired bot peer. */
export function createPairedBotPeerWorkSnapshotsAtom(input: {
  readonly pairedBotPeersAtom: (target: BotTarget) => Atom.Atom<ReadonlyArray<PairedBotPeer>>;
  readonly peerWorkValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<BotPeerWorkSnapshot>>;
  readonly labelPrefix?: string;
}) {
  const prefix = input.labelPrefix ?? "environment";
  const family = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const target: BotTarget = {
      environmentId: key.slice(0, separator) as EnvironmentId,
      threadId: key.slice(separator + 1) as ThreadId,
    };
    return Atom.make((get): ReadonlyArray<BotPeerWorkSnapshot> => {
      const peers = get(input.pairedBotPeersAtom(target));
      const newestBySource = new Map<EnvironmentId, BotPeerWorkSnapshot>();
      for (const peer of peers) {
        const snapshots = get(input.peerWorkValueAtom(peer.environmentId));
        for (const snapshot of snapshots) {
          const existing = newestBySource.get(snapshot.sourceEnvironmentId);
          if (existing === undefined || snapshot.capturedAt > existing.capturedAt) {
            newestBySource.set(snapshot.sourceEnvironmentId, snapshot);
          }
        }
      }
      const next = [...newestBySource.values()].sort((left, right) =>
        left.sourceEnvironmentId.localeCompare(right.sourceEnvironmentId),
      );
      const previous = Option.getOrNull(get.self<ReadonlyArray<BotPeerWorkSnapshot>>());
      return previous !== null && samePeerWorkSnapshots(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`${prefix}-paired-bot-peer-work:${target.environmentId}`));
  });
  return (target: BotTarget) => family(`${target.environmentId}\u0000${target.threadId}`);
}

function samePairedBotWorkSources(
  left: PairedBotWorkSources,
  right: PairedBotWorkSources,
): boolean {
  if (
    left.peers !== right.peers ||
    !sameStringSet(left.botGroupIds, right.botGroupIds) ||
    !sameStringSet(left.connectedEnvironmentIds, right.connectedEnvironmentIds) ||
    !samePeerWorkSnapshots(left.peerWorkSnapshots, right.peerWorkSnapshots) ||
    left.peerDelegations.length !== right.peerDelegations.length
  ) {
    return false;
  }
  return left.peerDelegations.every(
    (entry, index) =>
      entry.peer.environmentId === right.peerDelegations[index]?.peer.environmentId &&
      entry.peer.threadId === right.peerDelegations[index]?.peer.threadId &&
      arrayElementsEqual(entry.shells, right.peerDelegations[index]!.shells),
  );
}

/** Group IDs and peer local delegated shells across the shown bot and its paired peers. */
export function createPairedBotWorkSourcesAtom(input: {
  readonly pairedBotPeersAtom: (target: BotTarget) => Atom.Atom<ReadonlyArray<PairedBotPeer>>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
  readonly pairedBotPeerWorkSnapshotsAtom: (
    target: BotTarget,
  ) => Atom.Atom<ReadonlyArray<BotPeerWorkSnapshot>>;
  readonly quietThreadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "group"> | null>;
  readonly descendantSubagentsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
  readonly labelPrefix?: string;
}) {
  const prefix = input.labelPrefix ?? "environment";
  const family = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const target: BotTarget = {
      environmentId: key.slice(0, separator) as EnvironmentId,
      threadId: key.slice(separator + 1) as ThreadId,
    };
    return Atom.make((get): PairedBotWorkSources => {
      const peers = get(input.pairedBotPeersAtom(target));
      const connectedEnvironmentIds = get(input.connectedEnvironmentIdsAtom);
      const peerWorkSnapshots = get(input.pairedBotPeerWorkSnapshotsAtom(target));
      const botGroupIds = new Set<string>();
      const peerDelegations: PairedBotPeerDelegations[] = [];
      for (const peer of peers) {
        const ref = { environmentId: peer.environmentId, threadId: peer.threadId };
        const groupId = get(input.quietThreadShellAtom(ref))?.group?.id;
        if (groupId !== undefined) botGroupIds.add(groupId);
        if (peer.environmentId !== target.environmentId || peer.threadId !== target.threadId) {
          peerDelegations.push({
            peer,
            shells: get(input.descendantSubagentsAtom(ref)),
          });
        }
      }
      const next: PairedBotWorkSources = {
        peers,
        botGroupIds,
        peerDelegations,
        connectedEnvironmentIds,
        peerWorkSnapshots,
      };
      const previous = Option.getOrNull(get.self<PairedBotWorkSources>());
      return previous !== null && samePairedBotWorkSources(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`${prefix}-paired-bot-work-sources:${target.environmentId}`));
  });
  return (target: BotTarget) => family(`${target.environmentId}\u0000${target.threadId}`);
}

/** True when the shown bot or any paired peer advertises token usage support or cached snapshots. */
export function createPairedBotTokensSupportedAtom(input: {
  readonly pairedBotPeersAtom: (target: BotTarget) => Atom.Atom<ReadonlyArray<PairedBotPeer>>;
  readonly pairedBotPeerWorkSnapshotsAtom: (
    target: BotTarget,
  ) => Atom.Atom<ReadonlyArray<BotPeerWorkSnapshot>>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "environment"> | null>;
  readonly labelPrefix?: string;
}) {
  const prefix = input.labelPrefix ?? "environment";
  const family = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const target: BotTarget = {
      environmentId: key.slice(0, separator) as EnvironmentId,
      threadId: key.slice(separator + 1) as ThreadId,
    };
    return Atom.make(
      (get) =>
        get(input.pairedBotPeersAtom(target)).some(
          (peer) =>
            get(input.serverConfigValueAtom(peer.environmentId))?.environment.capabilities
              .botTokenUsage === true,
        ) || get(input.pairedBotPeerWorkSnapshotsAtom(target)).length > 0,
    ).pipe(Atom.withLabel(`${prefix}-paired-bot-tokens-supported:${target.environmentId}`));
  });
  return (target: BotTarget) => family(`${target.environmentId}\u0000${target.threadId}`);
}

/** The folder a machine's bot works in, or null while it offers no bot. */
export function createBotWorkspaceRootAtom(input: {
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "bot"> | null>;
  readonly labelPrefix?: string;
}) {
  const prefix = input.labelPrefix ?? "environment";
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => get(input.serverConfigValueAtom(environmentId))?.bot?.workspaceRoot ?? null,
    ).pipe(Atom.withLabel(`${prefix}-bot-workspace-root:${environmentId}`)),
  );
}

/** Every machine that offers a bot, preserving array identity when unchanged. */
export function createBotEnvironmentIdsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "bot"> | null>;
  readonly label?: string;
}) {
  return Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const next = [...enabledEnvironmentIds(get(input.catalogValueAtom))].filter(
      (environmentId) => get(input.serverConfigValueAtom(environmentId))?.bot !== undefined,
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null && arrayElementsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel(input.label ?? "environment-bot-ids"));
}

function isBotResponseBoundary(item: BotTurnItemRow["item"]): boolean {
  if (item.type === "notification") return true;
  if (item.type !== "user_message") return false;
  return item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer";
}

function cleanBotMarkdownLine(line: string): string {
  let text = line.trim();
  if (text.length === 0) return "";
  text = text.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "");
  text = text.replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/[`*_~]+/g, "");
  return text.replace(/\s+/g, " ").trim();
}

function isDecorativeBotMarkdownLine(line: string): boolean {
  return /^[-*_]{3,}$/.test(line) || /^\|?[\s:-]+\|[\s|:-]*$/.test(line);
}

function isBotHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  return /^#{1,6}\s+\S/.test(trimmed) || /^\*\*[^*]+\*\*$/.test(trimmed);
}

/**
 * Extracts one readable prose line from agent-authored Markdown while skipping fenced code blocks,
 * so compact bot capsules show what the agent is saying rather than raw commands or syntax noise.
 */
export function formatBotAgentTextSnippet(
  rawText: string,
  kind: "assistant" | "reasoning",
): string | null {
  const lines = rawText.split(/\r?\n/);
  let inCodeFence = false;
  const proseLines: string[] = [];
  let latestHeading: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || trimmed.length === 0 || isDecorativeBotMarkdownLine(trimmed)) continue;

    const cleaned = cleanBotMarkdownLine(trimmed);
    if (cleaned.length === 0) continue;

    if (kind === "reasoning" && isBotHeadingLine(trimmed)) {
      latestHeading = cleaned;
    }
    proseLines.push(cleaned);
  }

  if (kind === "reasoning" && latestHeading !== null) return latestHeading;
  if (proseLines.length === 0) return null;

  const last = proseLines.at(-1)!;
  // Avoid flashing a 1–3 char token right after a newline while an earlier prose line exists.
  if (last.length < 4 && proseLines.length > 1) {
    return proseLines.at(-2)!;
  }
  return last;
}

/** Finds the latest assistant message in the active turn so live text deltas can be subscribed to. */
export function findLatestActiveBotAssistantItemId(
  turnItems: ReadonlyArray<BotTurnItemRow>,
): string | undefined {
  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!.item;
    if (isBotResponseBoundary(item)) return undefined;
    if (item.type === "assistant_message") return item.id;
  }
  return undefined;
}

/**
 * Resolves the latest agent-authored text in the current turn (assistant message, reasoning, or
 * proposed plan), ignoring CLI commands and other tool calls.
 */
export function resolveBotAgentText(
  turnItems: ReadonlyArray<BotTurnItemRow>,
  liveAssistantItemId: string | undefined,
  liveAssistantText: string | null,
): {
  readonly text: string | null;
  readonly hasReasoning: boolean;
  readonly emotion: BotEmotionLabel | null;
} {
  let hasReasoning = false;
  let resolved: string | null = null;
  let emotion: BotEmotionLabel | null = null;

  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!.item;
    if (isBotResponseBoundary(item)) break;

    if (item.type === "reasoning") {
      hasReasoning = true;
      if (resolved === null) {
        resolved = formatBotAgentTextSnippet(item.text, "reasoning");
      }
      continue;
    }

    if (item.type === "dynamic_tool") {
      const sent = item.status === "completed" ? botMessageFromToolItem(item) : undefined;
      if (sent !== undefined) {
        if (emotion === null && sent.emotion !== undefined) {
          emotion = sent.emotion.label;
        }
        if (resolved === null) {
          resolved = formatBotAgentTextSnippet(sent.text, "assistant");
        }
      }
      continue;
    }

    if (resolved !== null) continue;

    if (item.type === "assistant_message") {
      const source =
        item.id === liveAssistantItemId && liveAssistantText !== null
          ? liveAssistantText
          : item.text;
      resolved = formatBotAgentTextSnippet(source, "assistant");
      continue;
    }
    if (item.type === "proposed_plan") {
      resolved = formatBotAgentTextSnippet(item.markdown, "assistant");
    }
  }

  return { text: resolved, hasReasoning, emotion };
}

const ACTIVE_BOT_RUN_STATUSES = new Set<ThreadStructure["runs"][number]["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function isSettledCompactionStatus(
  status: ThreadStructure["turnItems"][number]["status"],
): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export interface BotComposerPendingMessage {
  readonly id: string;
  readonly text?: string | undefined;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}

export interface BotComposerSendState {
  readonly running: boolean;
  readonly activeRunId: RunId | null;
  readonly canSteer: boolean;
  readonly dispatchMode: ComposerDispatchMode;
}

/**
 * Resolves how a bot composer send should be dispatched so active runs steer even before full
 * thread detail hydrates, when list status is masked by a pending request or wait state, or
 * during rapid back-to-back sends before projection catch-up.
 */
export function resolveBotComposerSendState(input: {
  readonly shell: Pick<EnvironmentThreadShell, "runtime"> | null;
  readonly projection: ThreadStructure | null;
  readonly pendingMessages?: ReadonlyArray<BotComposerPendingMessage> | undefined;
}): BotComposerSendState {
  const activeRun = input.projection === null ? null : resolveActiveThreadRun(input.projection);
  const shellRuntimeStale =
    input.projection !== null &&
    ((input.shell?.runtime?.activeRunId != null &&
      input.projection.runs.some(
        (run) =>
          run.id === input.shell?.runtime?.activeRunId && !ACTIVE_BOT_RUN_STATUSES.has(run.status),
      )) ||
      (input.shell?.runtime?.status === "queued" &&
        activeRun === null &&
        !input.projection.runs.some((run) => run.status === "queued" && run.queueHeld !== true)));
  const shellRuntimeActive = threadRuntimeIsActive(input.shell?.runtime) && !shellRuntimeStale;
  const unprojectedSends = (input.pendingMessages ?? []).filter(
    (pending) =>
      !(
        input.projection?.messages.some((message) => message.id === pending.id) ||
        input.projection?.runs.some((run) => run.userMessageId === pending.id)
      ),
  );
  const running = activeRun !== null || shellRuntimeActive || unprojectedSends.length > 0;
  const activeRunId =
    activeRun?.id ?? (shellRuntimeActive ? (input.shell?.runtime?.activeRunId ?? null) : null);
  const activeRunMessage =
    activeRun === null
      ? undefined
      : input.projection?.messages.find((message) => message.id === activeRun.userMessageId);
  const activeCompactSettled =
    input.projection !== null &&
    activeRunId !== null &&
    input.projection.turnItems.some(
      (item) =>
        item.runId === activeRunId &&
        item.type === "compaction" &&
        isSettledCompactionStatus(item.status),
    );
  const pendingCompactCommand = unprojectedSends.some((pending) =>
    isCompactionCommandMessage({
      role: "user",
      text: pending.text ?? "",
      ...(pending.attachments === undefined ? {} : { attachments: pending.attachments }),
    }),
  );
  const compactCommandIsActive =
    pendingCompactCommand ||
    (activeRunMessage !== undefined &&
      isCompactionCommandMessage(activeRunMessage) &&
      !activeCompactSettled);
  const compactionRunning =
    input.projection !== null &&
    activeRunId !== null &&
    input.projection.turnItems.some(
      (item) =>
        item.runId === activeRunId && item.type === "compaction" && item.status === "running",
    );
  const canSteer = threadCanSteer(input.projection, {
    compactCommandIsActive,
    compactionRunning,
    activeRunId,
  });
  const dispatchMode = resolveComposerDispatchMode({
    running,
    alternateModifier: false,
    canSteer,
    alwaysSteer: true,
  });
  return { running, activeRunId, canSteer, dispatchMode };
}
