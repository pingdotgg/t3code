/** The active organization's workspace defaults, as the preferences keep them. */
import { createMobileOrgDefaults } from "@t3tools/client-runtime/state/cabricodeMobileOrgDefaults";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";

export const orgDefaults = createMobileOrgDefaults({
  label: "mobile",
  storedAtom: Atom.make((get) => {
    const preferences = get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences) ? (preferences.value.orgDefaults ?? null) : null;
  }).pipe(Atom.keepAlive, Atom.withLabel("mobile:stored-org-defaults")),
});

/** Null when the person signs out or changes organization, so nothing of the last one stays. */
export function storeOrgDefaults(stored: string | null): void {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, { orgDefaults: stored });
}
