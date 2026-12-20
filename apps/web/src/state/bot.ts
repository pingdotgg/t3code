import {
  createBotTargetAtom,
  createPairedBotPeersAtom,
  type BotTarget,
  type PairedBotPeer,
} from "@t3tools/client-runtime/state/bot";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { botSync } from "./botSync";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

const botEnvironmentIdAtom = Atom.make((get) => {
  get.addFinalizer(
    subscribeClientSettings(() => get.setSelf(getClientSettings().botEnvironmentId)),
  );
  return getClientSettings().botEnvironmentId;
}).pipe(Atom.withLabel("web-bot-environment-id"));

/** The bot this device shows: its machine and thread, or null when no machine offers one. */
export const botTargetAtom = createBotTargetAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  botEnvironmentIdAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  botSyncStatusValueAtom: botSync.statusValueAtom,
});

/** The shown bot together with every BotSync peer paired with it. */
export const pairedBotPeersAtom = createPairedBotPeersAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  botSyncStatusValueAtom: botSync.statusValueAtom,
});

export interface PairedBotPeerDelegations {
  readonly peer: PairedBotPeer;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
}

export interface PairedBotWorkSources {
  readonly peers: ReadonlyArray<PairedBotPeer>;
  readonly botGroupIds: ReadonlySet<string>;
  readonly peerDelegations: ReadonlyArray<PairedBotPeerDelegations>;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function samePairedBotWorkSources(
  left: PairedBotWorkSources,
  right: PairedBotWorkSources,
): boolean {
  if (
    left.peers !== right.peers ||
    !sameStringSet(left.botGroupIds, right.botGroupIds) ||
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

const pairedBotWorkSourcesFamily = Atom.family((key: string) => {
  const separator = key.indexOf("\u0000");
  const target: BotTarget = {
    environmentId: key.slice(0, separator) as EnvironmentId,
    threadId: key.slice(separator + 1) as ThreadId,
  };
  return Atom.make((get): PairedBotWorkSources => {
    const peers = get(pairedBotPeersAtom(target));
    const botGroupIds = new Set<string>();
    const peerDelegations: PairedBotPeerDelegations[] = [];
    for (const peer of peers) {
      const ref = { environmentId: peer.environmentId, threadId: peer.threadId };
      const groupId = get(environmentThreadShells.quietThreadShellAtom(ref))?.group?.id;
      if (groupId !== undefined) botGroupIds.add(groupId);
      if (peer.environmentId !== target.environmentId || peer.threadId !== target.threadId) {
        peerDelegations.push({
          peer,
          shells: get(environmentThreadShells.descendantSubagentsAtom(ref)),
        });
      }
    }
    const next: PairedBotWorkSources = { peers, botGroupIds, peerDelegations };
    const previous = Option.getOrNull(get.self<PairedBotWorkSources>());
    return previous !== null && samePairedBotWorkSources(previous, next) ? previous : next;
  }).pipe(Atom.withLabel(`web-paired-bot-work-sources:${target.environmentId}`));
});

/** Group IDs and peer local delegated shells across the shown bot and its paired peers. */
export const pairedBotWorkSourcesAtom = (target: BotTarget) =>
  pairedBotWorkSourcesFamily(`${target.environmentId}\u0000${target.threadId}`);

const pairedBotTokensSupportedFamily = Atom.family((key: string) => {
  const separator = key.indexOf("\u0000");
  const target: BotTarget = {
    environmentId: key.slice(0, separator) as EnvironmentId,
    threadId: key.slice(separator + 1) as ThreadId,
  };
  return Atom.make((get) =>
    get(pairedBotPeersAtom(target)).some(
      (peer) =>
        get(serverEnvironment.configValueAtom(peer.environmentId))?.environment.capabilities
          .botTokenUsage === true,
    ),
  ).pipe(Atom.withLabel(`web-paired-bot-tokens-supported:${target.environmentId}`));
});

/** True when the shown bot or any paired peer advertises token usage support. */
export const pairedBotTokensSupportedAtom = (target: BotTarget) =>
  pairedBotTokensSupportedFamily(`${target.environmentId}\u0000${target.threadId}`);

/** The folder a machine's bot works in, or null while it offers no bot. */
export const botWorkspaceRootAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.bot?.workspaceRoot ?? null,
  ).pipe(Atom.withLabel(`web-bot-workspace-root:${environmentId}`)),
);

/** Every machine that offers a bot, for choosing which one this device shows. */
export const botEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const next = [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].filter(
    (environmentId) => get(serverEnvironment.configValueAtom(environmentId))?.bot !== undefined,
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null &&
    previous.length === next.length &&
    previous.every((environmentId, index) => environmentId === next[index])
    ? previous
    : next;
}).pipe(Atom.withLabel("web-bot-environment-ids"));
