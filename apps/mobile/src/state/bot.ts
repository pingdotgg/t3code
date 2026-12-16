import { createBotTargetAtom } from "@t3tools/client-runtime/state/bot";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { mobilePreferencesAtom } from "./preferences";
import { serverEnvironment } from "./server";

const botEnvironmentIdAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? (preferences.value.botEnvironmentId ?? null) : null;
}).pipe(Atom.withLabel("mobile-bot-environment-id"));

export const botTargetAtom = createBotTargetAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  botEnvironmentIdAtom,
});
