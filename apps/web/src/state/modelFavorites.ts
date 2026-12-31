import { createModelFavorites } from "@t3tools/client-runtime/state/model-favorites";

import { environmentCatalog } from "~/connection/catalog";
import { serverEnvironment } from "~/state/server";

export const modelFavorites = createModelFavorites({
  updateSettings: serverEnvironment.updateSettings,
  settingsValueAtom: serverEnvironment.settingsValueAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
});
