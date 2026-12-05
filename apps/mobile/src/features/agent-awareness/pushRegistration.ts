import { EnvironmentRegistry, EnvironmentSupervisor } from "@l3tools/client-runtime/connection";
import { request } from "@l3tools/client-runtime/rpc";
import { type EnvironmentId, WS_METHODS } from "@l3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AppState } from "react-native";

import * as MobileStorage from "../../persistence/mobile-storage";
import {
  forgetAgentAwarenessPushToken,
  readAgentAwarenessPushToken,
  subscribeAgentAwarenessPushToken,
} from "./pushToken";

// Also catches an environment that connected since the last sync.
const SYNC_INTERVAL = "60 seconds";
const REQUEST_TIMEOUT = "15 seconds";
const UNREGISTER_TIMEOUT = "3 seconds";

// The token each environment last accepted, and the catalog entry it was told through. A
// changed entry, such as a new credential and so a new session, is told again.
const syncedTokens = new Map<
  EnvironmentId,
  { readonly entry: unknown; readonly pushToken: string | null }
>();
let requestSync = () => {};

/** Re-reads the push token and brings every environment up to date with it. */
export function requestAgentAwarenessPushSync(): void {
  requestSync();
}

// Older servers do not answer the push methods; ask only those that say they do.
const environmentSupportsPush = Effect.gen(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  return Option.exists(
    prepared,
    (connection) => connection.descriptor?.capabilities.mobilePush === true,
  );
});

/** Whether the environment acknowledged; one without push support is asked again next sync. */
const tellEnvironment = Effect.fn("pushRegistration.tellEnvironment")(function* (
  deviceId: string,
  pushToken: string | null,
) {
  if (!(yield* environmentSupportsPush)) return false;
  yield* pushToken === null
    ? request(WS_METHODS.mobilePushUnregister, { deviceId })
    : request(WS_METHODS.mobilePushRegister, { deviceId, pushToken });
  return true;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const storage = yield* MobileStorage.MobileStorage;
    const deviceId = yield* storage.loadOrCreateAgentAwarenessDeviceId.pipe(Effect.option);
    if (Option.isNone(deviceId)) return;
    const requests = yield* Queue.sliding<void>(1);
    requestSync = () => Queue.offerUnsafe(requests, undefined);

    const sync = Effect.gen(function* () {
      const token = yield* readAgentAwarenessPushToken().pipe(Effect.option);
      // A failed read says nothing about the token, so it changes no registration.
      if (Option.isNone(token)) return;
      const pushToken = token.value.status === "available" ? token.value.pushToken : null;
      const entries = yield* SubscriptionRef.get(registry.entries);
      for (const environmentId of syncedTokens.keys()) {
        if (!entries.has(environmentId)) syncedTokens.delete(environmentId);
      }
      yield* Effect.forEach(
        entries,
        Effect.fnUntraced(function* ([environmentId, entry]) {
          // A switched-off environment was told to forget this device and is not told again.
          if (!entry.enabled) return;
          const synced = syncedTokens.get(environmentId);
          if (synced?.entry === entry && synced.pushToken === pushToken) return;
          const state = yield* registry.state(environmentId).pipe(Effect.option);
          if (Option.isNone(state) || state.value.phase !== "connected") return;
          const told = yield* registry
            .run(environmentId, tellEnvironment(deviceId.value, pushToken))
            .pipe(Effect.timeout(REQUEST_TIMEOUT), Effect.exit);
          // The capability is read from the connection, so a server upgraded since is asked again.
          if (Exit.isSuccess(told) && told.value) {
            syncedTokens.set(environmentId, { entry, pushToken });
          }
        }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("mobile.agentAwareness.pushSync"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const unsubscribeToken = subscribeAgentAwarenessPushToken(requestSync);
        const appState = AppState.addEventListener("change", (next) => {
          if (next !== "active") return;
          // Expo can rotate the token while the app is away; environments hear only of a change.
          forgetAgentAwarenessPushToken();
          requestSync();
        });
        return { unsubscribeToken, appState };
      }),
      ({ unsubscribeToken, appState }) =>
        Effect.sync(() => {
          unsubscribeToken();
          appState.remove();
          requestSync = () => {};
        }),
    );
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach(() => Effect.sync(requestSync)),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(requests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => sync),
      Effect.forkScoped,
    );
    yield* Effect.sync(requestSync).pipe(
      Effect.repeat(Schedule.spaced(SYNC_INTERVAL)),
      Effect.forkScoped,
    );
  }),
);

/** Before an environment is removed or switched off, so it stops alerting this device. */
export const unregisterAgentAwarenessPush = Effect.fn("pushRegistration.unregister")(function* (
  environmentId: EnvironmentId,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const storage = yield* MobileStorage.MobileStorage;
  const deviceId = yield* storage.loadAgentAwarenessDeviceId.pipe(Effect.orElseSucceed(() => null));
  syncedTokens.delete(environmentId);
  if (deviceId === null) return;
  yield* registry
    .run(environmentId, tellEnvironment(deviceId, null))
    .pipe(Effect.timeout(UNREGISTER_TIMEOUT), Effect.ignoreCause);
});
