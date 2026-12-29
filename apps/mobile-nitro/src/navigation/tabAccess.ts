import { hasBotsAccessAtom, hasMessagingAccessAtom } from "../features/messaging/messagingState.ts";
import { readPreferences, savePreferences } from "../state/preferences.ts";
import { appAtomRegistry } from "../state/registry.ts";
import type { AccountTab } from "./navigationTabs.ts";

const TAB_ACCESS = { messaging: hasMessagingAccessAtom, bots: hasBotsAccessAtom } as const;

/**
 * Shows Ping and Bots once a computer offers them. Access is remembered, not followed: a computer
 * going offline isn't losing access, and every tab change remounts the navigator.
 */
export function installTabAccess(): () => void {
  const stops = (["messaging", "bots"] as const).map((tab: AccountTab) =>
    appAtomRegistry.subscribe(
      TAB_ACCESS[tab],
      (hasAccess) => {
        const known = readPreferences().accessibleNavigationTabs;
        if (!hasAccess || known.includes(tab)) return;
        void savePreferences({ accessibleNavigationTabs: [...known, tab] }).catch(() => undefined);
      },
      { immediate: true },
    ),
  );
  return () => {
    for (const stop of stops) stop();
  };
}
