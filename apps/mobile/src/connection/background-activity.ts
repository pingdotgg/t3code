import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { whenLaunchQuietOnScreen } from "../lib/launchSettled";
import * as MobileStorage from "../persistence/mobile-storage";
import { appState } from "./app-state";

export { appState };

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
// Its first report goes to every machine at once. It asks hosts to keep work going for an app on
// screen, so one that is left before that has nothing to report.
export const layerReporter = Layer.effectDiscard(
  Effect.promise(whenLaunchQuietOnScreen).pipe(
    Effect.andThen(Layer.build(activity.layerReporter)),
    Effect.forkScoped,
  ),
);
