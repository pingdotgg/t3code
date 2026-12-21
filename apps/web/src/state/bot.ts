import {
  createBotEnvironmentIdsAtom,
  createBotTargetAtom,
  createBotWorkspaceRootAtom,
  createConnectedEnvironmentIdsAtom,
  createPairedBotPeersAtom,
  createPairedBotPeerWorkSnapshotsAtom,
  createPairedBotTokensSupportedAtom,
  createPairedBotWorkSourcesAtom,
} from "@t3tools/client-runtime/state/bot";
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

/** Connected environment IDs across the enabled catalog, preserving set identity when unchanged. */
export const connectedEnvironmentIdsAtom = createConnectedEnvironmentIdsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  label: "web-connected-environment-ids",
});

/** Synced coding/token metadata snapshots stored by any paired bot peer. */
export const pairedBotPeerWorkSnapshotsAtom = createPairedBotPeerWorkSnapshotsAtom({
  pairedBotPeersAtom,
  peerWorkValueAtom: botSync.peerWorkValueAtom,
  labelPrefix: "web",
});

/** Group IDs and peer local delegated shells across the shown bot and its paired peers. */
export const pairedBotWorkSourcesAtom = createPairedBotWorkSourcesAtom({
  pairedBotPeersAtom,
  connectedEnvironmentIdsAtom,
  pairedBotPeerWorkSnapshotsAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
  labelPrefix: "web",
});

/** True when the shown bot or any paired peer advertises token usage support. */
export const pairedBotTokensSupportedAtom = createPairedBotTokensSupportedAtom({
  pairedBotPeersAtom,
  pairedBotPeerWorkSnapshotsAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  labelPrefix: "web",
});

/** The folder a machine's bot works in, or null while it offers no bot. */
export const botWorkspaceRootAtom = createBotWorkspaceRootAtom({
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  labelPrefix: "web",
});

/** Every machine that offers a bot, for choosing which one this device shows. */
export const botEnvironmentIdsAtom = createBotEnvironmentIdsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  label: "web-bot-environment-ids",
});
