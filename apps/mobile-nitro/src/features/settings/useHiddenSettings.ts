import { useAtomValue } from "@effect/atom-react";
import type { HiddenSettingsState } from "@t3tools/client-runtime/hidden-settings";

import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";

export function useHiddenSettingsState(): HiddenSettingsState {
  const { hiddenSettingsUnlocked, foldBackgroundUpdates } = useAtomValue(preferencesAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return {
    hiddenSettingsUnlocked,
    foldBackgroundUpdates,
    captainModeEnabled: [...presentations.values()].some(
      ({ connection, serverConfig }) =>
        connection.phase === "connected" && serverConfig?.settings.captainModeEnabled === true,
    ),
  };
}
