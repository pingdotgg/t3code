import {
  createBotTargetAtom,
  createConnectedEnvironmentIdsAtom,
  createPairedBotPeersAtom,
  createPairedBotPeerWorkSnapshotsAtom,
  createPairedBotTokensSupportedAtom,
  createPairedBotWorkSourcesAtom,
} from "@t3tools/client-runtime/state/bot";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { botSync } from "./botSync";
import { mobilePreferencesAtom } from "./preferences";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

const botEnvironmentIdAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? (preferences.value.botEnvironmentId ?? null) : null;
}).pipe(Atom.withLabel("mobile-bot-environment-id"));

/** The bot's conversation shows its messages without the steps of its runs, until turned off. */
export const botCleanViewAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return !(AsyncResult.isSuccess(preferences) && preferences.value.botCleanView === false);
}).pipe(Atom.withLabel("mobile-bot-clean-view"));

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
  label: "mobile-connected-environment-ids",
});

/** Synced coding/token metadata snapshots stored by any paired bot peer. */
export const pairedBotPeerWorkSnapshotsAtom = createPairedBotPeerWorkSnapshotsAtom({
  pairedBotPeersAtom,
  peerWorkValueAtom: botSync.peerWorkValueAtom,
  labelPrefix: "mobile",
});

/** Group IDs and peer local delegated shells across the shown bot and its paired peers. */
export const pairedBotWorkSourcesAtom = createPairedBotWorkSourcesAtom({
  pairedBotPeersAtom,
  connectedEnvironmentIdsAtom,
  pairedBotPeerWorkSnapshotsAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
  labelPrefix: "mobile",
});

/** True when the shown bot or any paired peer advertises token usage support. */
export const pairedBotTokensSupportedAtom = createPairedBotTokensSupportedAtom({
  pairedBotPeersAtom,
  pairedBotPeerWorkSnapshotsAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  labelPrefix: "mobile",
});
