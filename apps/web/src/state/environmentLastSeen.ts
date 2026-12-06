import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../connection/catalog";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";

const STORAGE_KEY = "t3code:environment-last-seen";
const LastSeen = Schema.Record(Schema.String, Schema.Number);

export function useEnvironmentLastSeen(): Readonly<Record<string, number>> {
  return useLocalStorage(STORAGE_KEY, {}, LastSeen)[0];
}

export function clearEnvironmentLastSeen(id: EnvironmentId): void {
  writeLocalStorageValue(STORAGE_KEY, ({ [id]: _removed, ...rest }) => rest, {}, LastSeen);
}

const observationsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return null;
  return {
    entries: catalog.entries,
    connected: get(environmentSummaries.connectedEnvironmentIdsAtom),
  };
});

/** Remember both ends of a connection even when Settings is closed. */
export function startEnvironmentLastSeen(): void {
  let previous = new Set<EnvironmentId>();
  const record = (leaving: boolean) => {
    const observation = appAtomRegistry.get(observationsAtom);
    if (observation === null) return;
    const connected = new Set(observation.connected);
    const stored = readLocalStorageValue(STORAGE_KEY, {}, LastSeen);
    // The catalog can gain machines after it is ready, so only a removal forgets one.
    const next = { ...stored };
    const now = Date.now();
    for (const id of observation.entries.keys()) {
      const online = connected.has(id);
      const seen = online !== previous.has(id) || (leaving && online) ? now : stored[id];
      if (seen !== undefined) next[id] = seen;
    }
    previous = connected;
    if (!shallow(next, stored)) writeLocalStorageValue(STORAGE_KEY, next, {}, LastSeen);
  };
  appAtomRegistry.subscribe(observationsAtom, () => record(false), { immediate: true });
  window.addEventListener("pagehide", () => record(true));
}
