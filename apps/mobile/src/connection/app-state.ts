import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import { AppState } from "react-native";

export const appState: BackgroundActivity.AppStateSource = {
  current: () => AppState.currentState,
  onChange: (listener) => {
    const subscription = AppState.addEventListener("change", listener);
    return () => subscription.remove();
  },
};
