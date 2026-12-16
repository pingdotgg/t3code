import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Battery from "expo-battery";
import { AppState } from "react-native";

import * as MobileStorage from "../persistence/mobile-storage";
import { makeLowPowerModeSource } from "./low-power-mode";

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
  lowPowerMode: makeLowPowerModeSource({
    read: Battery.isLowPowerModeEnabledAsync,
    onEvent: (listener) => {
      const subscription = Battery.addLowPowerModeListener(({ lowPowerMode }) =>
        listener(lowPowerMode),
      );
      return () => subscription.remove();
    },
    onActive: (listener) => {
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") listener();
      });
      return () => subscription.remove();
    },
  }),
});

export const layerObserver = activity.layerObserver;
export const layerReporter = activity.layerReporter;
