import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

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

/** The servers this browser turned Auto on for, so it can turn it off for one that was offline. */
const TOLD_STORAGE_KEY = "t3code:auto-placement-servers:v1";
const ToldSchema = Schema.Array(Schema.String);

/** Connected servers whose settings this client may write, by connection. */
const writableServersAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const connection = Option.getOrUndefined(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
    );
    return connection?.phase === "connected" &&
      get(serverEnvironment.settingsValueAtom(environmentId)) !== null &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthSettingsWriteScope,
      )
      ? [{ environmentId, generation: connection.generation }]
      : [];
  }),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-auto-placement-servers"));

/**
 * Copies Auto machine selection to every connected server, which places subagents by it even with
 * no app open. Each server is told once per connection and change, so two apps with different
 * settings do not overwrite each other in turn. An app with Auto off tells only servers it turned
 * it on for: a fresh browser must not turn Auto off for everyone.
 */
export function startAutoPlacementServerCopy(): () => void {
  const sent = new Map<EnvironmentId, string>();
  const copy = () => {
    if (!isClientSettingsHydrated()) return;
    const { loadBalancingEnabled: enabled, loadBalancingWeights: weights } = getClientSettings();
    for (const { environmentId, generation } of appAtomRegistry.get(writableServersAtom)) {
      const key = JSON.stringify([generation, enabled, weights]);
      const told = readLocalStorageValue(TOLD_STORAGE_KEY, [], ToldSchema);
      if (sent.get(environmentId) === key || (!enabled && !told.includes(environmentId))) continue;
      sent.set(environmentId, key);
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { autoPlacement: { enabled, weights } } } },
        { label: "copy Auto machine selection", reportFailure: false, reportDefect: false },
      ).then((result) => {
        if (result._tag !== "Success") return;
        const others = readLocalStorageValue(TOLD_STORAGE_KEY, [], ToldSchema).filter(
          (id) => id !== environmentId,
        );
        writeLocalStorageValue(
          TOLD_STORAGE_KEY,
          enabled ? [...others, environmentId] : others,
          [],
          ToldSchema,
        );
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
