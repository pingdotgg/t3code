// Keeps a screen that shows the owner's mail and other servers' text out of the app switcher's snapshot. iOS takes its
// snapshot as the app leaves the foreground, after it turns inactive, so the screen is covered while not active. On
// Android a cover drawn then is too late for Recents, so the window is marked secure (FLAG_SECURE) while the screen is
// open (the fork's module, modules/fork-secure), which also keeps it out of screenshots and recordings.
import { requireNativeModule } from "expo";
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";

import { coveredFor, secureWhileOpen } from "./memoryScreenModel";

type SecureScreen = { setSecureScreen(on: boolean): Promise<void> };

export function usePrivacyCover(): boolean {
  const [state, setState] = useState<string>(AppState.currentState ?? "active");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the app's foreground state (iOS) or marks the window secure (Android) for as long as the screen is open
  useEffect(() => {
    if (Platform.OS === "android") {
      const controls = requireNativeModule<SecureScreen>("ForkSecure");
      return secureWhileOpen(Platform.OS, (on) => void controls.setSecureScreen(on));
    }
    const subscription = AppState.addEventListener("change", setState);
    return () => subscription.remove();
  }, []);
  return coveredFor(Platform.OS, state);
}
