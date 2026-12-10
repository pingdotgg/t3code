import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import { readHoldWebhooksWhileOffline, readRelayConnection } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeRelayEnvironmentClient } from "./relayEnvironmentClient.ts";

const wakeHeldHooks = Effect.fn("HeldHooksWaker.wake")(function* () {
  if (!(yield* readHoldWebhooksWhileOffline)) return false;
  const connection = yield* readRelayConnection;
  if (connection === null) return false;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const client = yield* makeRelayEnvironmentClient(connection);
  const { pending } = yield* client.server.wakeHeldHooks({ params: { environmentId } });
  yield* Effect.annotateCurrentSpan({ "relay.inbox.pending": pending });
  return pending;
});

/**
 * Before a planned restart: T3 Connect holds this environment's webhook requests for `seconds`
 * and delivers them once it is back, even where the link never opted into holding.
 * Best effort; without a Connect link there is nothing to hold.
 */
export const holdHooksForRestart = Effect.fn("HeldHooksWaker.holdForRestart")(
  function* (seconds: number) {
    const connection = yield* readRelayConnection;
    if (connection === null) return;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    const client = yield* makeRelayEnvironmentClient(connection);
    yield* client.server.holdHooksForRestart({ params: { environmentId }, payload: { seconds } });
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("5 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not ask T3 Connect to hold webhooks through the restart", {
          cause,
        }),
      ),
    ),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const runtime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
    const wake = wakeHeldHooks().pipe(
      Effect.timeout("10 seconds"),
      Effect.retry({ schedule: Schedule.exponential("2 seconds"), times: 3 }),
      Effect.tap((pending) =>
        pending ? Effect.logInfo("T3 Connect is delivering held webhook requests") : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not ask T3 Connect to deliver held webhook requests", { cause }),
      ),
    );
    yield* runtime.tunnelConnected.pipe(
      // Coalesce cloudflared's several connections per reconnect into one wake.
      Stream.debounce("3 seconds"),
      Stream.runForEach(() => wake),
      Effect.forkScoped,
    );
  }),
);
