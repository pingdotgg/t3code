import type { HiddenSettingsState } from "@t3tools/client-runtime/hidden-settings";

import { useClientSettings } from "~/hooks/useSettings";
import { useEnvironments } from "~/state/environments";

export function useHiddenSettingsState(): HiddenSettingsState {
  const { environments } = useEnvironments();
  return {
    hiddenSettingsUnlocked: useClientSettings((settings) => settings.hiddenSettingsUnlocked),
    foldBackgroundUpdates: useClientSettings((settings) => settings.foldBackgroundUpdates),
    captainModeEnabled: environments.some(
      ({ connection, serverConfig }) =>
        connection.phase === "connected" && serverConfig?.settings.captainModeEnabled === true,
    ),
  };
}
