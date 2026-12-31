import { createModelFavorites } from "@t3tools/client-runtime/state/model-favorites";

import { environmentCatalog } from "./environmentCatalog.ts";
import { serverEnvironment } from "./server.ts";

export const modelFavorites = createModelFavorites({
  updateSettings: serverEnvironment.updateSettings,
  settingsValueAtom: serverEnvironment.settingsValueAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
});
