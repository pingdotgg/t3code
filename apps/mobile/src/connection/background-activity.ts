import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AppState } from "react-native";

import { whenLaunchQuiet } from "../lib/launchSettled";
import * as MobileStorage from "../persistence/mobile-storage";

export const appState: BackgroundActivity.AppStateSource = {
  current: () => AppState.currentState,
  onChange: (listener) => {
    const subscription = AppState.addEventListener("change", listener);
    return () => subscription.remove();
  },
};

const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: "mobile",
  clientId: MobileStorage.MobileStorage.pipe(
    Effect.flatMap((storage) => storage.loadOrCreateAgentAwarenessDeviceId),
    Effect.map((deviceId) => `mobile-${deviceId}`),
    Effect.orElseSucceed(() => "ephemeral-mobile-client"),
  ),
  appState,
});

export const layerObserver = activity.layerObserver;
// Its first report goes to every machine at once. Hosts only use it to keep background work going.
export const layerReporter = Layer.effectDiscard(
  Effect.promise(whenLaunchQuiet).pipe(
    Effect.andThen(Layer.build(activity.layerReporter)),
    Effect.forkScoped,
  ),
);
