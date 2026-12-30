import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  type HiddenSettingsState,
  isHiddenSettingsPhrase,
} from "@t3tools/client-runtime/hidden-settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Keyboard } from "react-native";

import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "./settings-navigation";

export function useHiddenSettingsState(): HiddenSettingsState {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { environments } = useEnvironments();
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : {};
  return {
    hiddenSettingsUnlocked: saved.hiddenSettingsUnlocked === true,
    foldBackgroundUpdates: saved.foldBackgroundUpdates === true,
    captainModeEnabled: environments.some(
      ({ connection, serverConfig }) =>
        connection.phase === "connected" && serverConfig?.settings.captainModeEnabled === true,
    ),
  };
}

/** Opens the hidden Labs section when a settings search is its phrase. True when it did. */
export function useOpenHiddenSettings() {
  const navigation = useNavigation();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  return (query: string): boolean => {
    if (!isHiddenSettingsPhrase(query)) return false;
    void savePreferences({ hiddenSettingsUnlocked: true });
    Keyboard.dismiss();
    openSettings(navigation, "SettingsLabs");
    return true;
  };
}
