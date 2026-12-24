import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";

/** Auto as this app last had it, and when the user changed it here; 0 for never. */
const CHANGE_STORAGE_KEY = "t3code:auto-placement-change:v1";
const ChangeSchema = Schema.NullOr(
  Schema.Struct({ settings: Schema.String, changedAt: Schema.Number }),
);

/** Connected servers whose settings this client may write, by connection. */
const writableServersAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const connection = Option.getOrUndefined(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
    );
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    return connection?.phase === "connected" &&
      settings !== null &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthSettingsWriteScope,
      )
      ? [
          {
            environmentId,
            generation: connection.generation,
            changedAt: settings.autoPlacement.changedAt,
          },
        ]
      : [];
  }),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-auto-placement-servers"));

/** When the user last changed Auto in this app. The first look at a fresh app is no change. */
function lastChangeHere(settings: string): number {
  const known = readLocalStorageValue(CHANGE_STORAGE_KEY, null, ChangeSchema);
  if (known?.settings === settings) return known.changedAt;
  const changedAt = known === null ? 0 : Date.now();
  writeLocalStorageValue(CHANGE_STORAGE_KEY, { settings, changedAt }, null, ChangeSchema);
  return changedAt;
}

/**
 * Copies Auto machine selection to every connected server, which places subagents by it even with
 * no app open. The newest change of any app wins, also on a server that was offline when it was
 * made. An app where the user never touched Auto only fills in servers that no app wrote yet.
 */
export function startAutoPlacementServerCopy(): () => void {
  const sent = new Map<EnvironmentId, string>();
  const copy = () => {
    if (!isClientSettingsHydrated()) return;
    const { loadBalancingEnabled: enabled, loadBalancingWeights: weights } = getClientSettings();
    const changedHere = lastChangeHere(JSON.stringify([enabled, weights]));
    if (changedHere === 0 && !enabled) return;
    const changedAt = Math.max(changedHere, 1);
    for (const server of appAtomRegistry.get(writableServersAtom)) {
      const { environmentId, generation } = server;
      // An older server drops the setting, so each connection is written once per change.
      const key = `${generation}:${changedAt}`;
      if (server.changedAt >= changedAt || sent.get(environmentId) === key) continue;
      sent.set(environmentId, key);
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { autoPlacement: { enabled, weights, changedAt } } } },
        { label: "copy Auto machine selection", reportFailure: false, reportDefect: false },
      ).then((result) => {
        if (result._tag !== "Success" && sent.get(environmentId) === key)
          sent.delete(environmentId);
      });
    }
  };
  const unsubscribes = [
    appAtomRegistry.subscribe(writableServersAtom, copy),
    subscribeClientSettings(copy),
    subscribeClientSettingsHydration(copy),
  ];
  copy();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
