import * as BackgroundActivity from "@t3tools/client-runtime/rpc/background-activity";
import * as Effect from "effect/Effect";
import { AppState } from "react-native";

import * as MobileStorage from "../persistence/mobile-storage";

const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: "mobile",
  clientId: MobileStorage.MobileStorage.pipe(
    Effect.flatMap((storage) => storage.loadOrCreateAgentAwarenessDeviceId),
    Effect.map((deviceId) => `mobile-${deviceId}`),
    Effect.orElseSucceed(() => "ephemeral-mobile-client"),
  ),
  appState: {
    current: () => AppState.currentState,
    onChange: (listener) => {
      const subscription = AppState.addEventListener("change", listener);
      return () => subscription.remove();
    },
  },
});

export const layerObserver = activity.layerObserver;
export const layerReporter = activity.layerReporter;
