import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";

import type { Preferences } from "../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";

/** The newest layout an agent set, in any environment, after this device's layout last changed. */
const newestFor = (preferences: Preferences) => {
  let newest: { layout: Preferences["threadRowLayout"]; setAt: string } | null = null;
  for (const { settings } of appAtomRegistry.get(environmentServerConfigsAtom).values()) {
    const setAt = settings.defaultSidebarRowLayoutSetAt;
    if (setAt > (newest?.setAt ?? preferences.threadRowLayoutSetAt ?? "")) {
      newest = { layout: settings.defaultSidebarRowLayout, setAt };
    }
  }
  return newest;
};

/** Like web and desktop, each agent set applies once; later edits in Settings win. */
export function installAgentThreadRowLayout(): () => void {
  // One save at a time, checking again when it ends; a set whose save failed waits for the next launch.
  let saving = false;
  let failedSetAt = "";
  const adopt = () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    if (saving || !AsyncResult.isSuccess(preferences)) return;
    const newest = newestFor(preferences.value);
    if (!newest || newest.setAt === failedSetAt) return;
    saving = true;
    let attempted = "";
    // Checked again inside the locked save, so an edit made meanwhile still wins.
    void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
      transform: (current) => {
        const next = newestFor(current);
        attempted = next?.setAt ?? "";
        return next ? { threadRowLayout: next.layout, threadRowLayoutSetAt: next.setAt } : {};
      },
    }).then((result) => {
      saving = false;
      if (!AsyncResult.isSuccess(result)) failedSetAt = attempted;
      adopt();
    });
  };
  const unsubscribes = [
    appAtomRegistry.subscribe(environmentServerConfigsAtom, adopt, { immediate: true }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, adopt),
  ];
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
