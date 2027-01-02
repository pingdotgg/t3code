import { mirrorModelFavorites } from "@t3tools/client-runtime/provider-models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelPreferences, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentCatalog } from "../../connection/catalog";
import { serverEnvironment } from "../../state/server";

export function mirrorMobileModelFavorites(
  registry: AtomRegistry.AtomRegistry,
  sourceEnvironmentId: EnvironmentId,
  changes: ServerSettingsPatch["setModelFavorites"],
  /** Null while the device's preferences are not read yet. */
  legacyFavorites?: ModelPreferences["favorites"] | null,
): void {
  if (!changes || changes.length === 0) return;
  const catalog = registry.get(environmentCatalog.catalogValueAtom);
  if (catalog.entries.size <= 1) return;
  mirrorModelFavorites({
    sourceEnvironmentId,
    changes,
    environmentIds: [...catalog.entries.keys()],
    isConnected: (environmentId) =>
      Option.match(AsyncResult.value(registry.get(environmentCatalog.stateAtom(environmentId))), {
        onNone: () => false,
        onSome: (connection) => connection.phase === "connected",
      }),
    readConfig: (environmentId) => registry.get(serverEnvironment.configValueAtom(environmentId)),
    canWriteSettings: (environmentId) =>
      registry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
    legacyFavorites,
    send: (environmentId, patch) => {
      void runAtomCommand(
        registry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        { reportFailure: false, reportDefect: false },
      );
    },
  });
}
