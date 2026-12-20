import { createBotTargetAtom } from "@t3tools/client-runtime/state/bot";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { botSync } from "./botSync";
import { mobilePreferencesAtom } from "./preferences";
import { serverEnvironment } from "./server";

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
