import { Connectivity } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Network from "expo-network";
import { AppState } from "react-native";

function networkStatus(state: Network.NetworkState): "unknown" | "offline" | "online" {
  if (state.isConnected === false) {
    return "offline";
  }
  if (state.isConnected === true) {
    return "online";
  }
  return "unknown";
}

const readNetworkStatus = () =>
  Network.getNetworkStateAsync().then(networkStatus, () => "unknown" as const);

// Started with the module, before the registry asks. Until it answers, the status is unknown,
// which connects as the network allows without blocking boot on an async native IPC read.
let latestStatus: "unknown" | "offline" | "online" | undefined;
const bootStatusRead = readNetworkStatus().then((status) => {
  latestStatus ??= status;
  return status;
});

export const layer = Connectivity.layer({
  status: Effect.sync(() => latestStatus ?? "unknown"),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let active = true;
        let heardChange = false;
        // A subscriber may have read "unknown" before the launch read answered, and the
        // listener below reports only later changes, so each one starts with the status now.
        // A change heard first is newer than this read's answer.
        void (latestStatus === undefined ? bootStatusRead : readNetworkStatus()).then((status) => {
          if (!heardChange) latestStatus = status;
          if (active && !heardChange) Queue.offerUnsafe(queue, status);
        });
        const networkSubscription = Network.addNetworkStateListener((state) => {
          heardChange = true;
          const next = networkStatus(state);
          latestStatus = next;
          Queue.offerUnsafe(queue, next);
        });
        const appStateSubscription = AppState.addEventListener("change", (state) => {
          if (state !== "active") {
            return;
          }
          void Network.getNetworkStateAsync()
            .then((current) => {
              if (active) {
                heardChange = true;
                const next = networkStatus(current);
                latestStatus = next;
                Queue.offerUnsafe(queue, next);
              }
            })
            .catch(() => undefined);
        });
        return {
          close: () => {
            active = false;
            networkSubscription.remove();
            appStateSubscription.remove();
          },
        };
      }),
      ({ close }) => Effect.sync(close),
    ).pipe(Effect.asVoid),
  ),
});
