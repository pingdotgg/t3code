import type { HeldHook } from "@t3tools/spacetime-relay/bindings/types";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SpacetimeRelay from "../relay/SpacetimeRelay.ts";
import * as WebhookDelivery from "./webhookDelivery.ts";

/** The module drops a request it held this long, so trying longer is pointless. */
const HOLD_MILLIS = 24 * 60 * 60 * 1000;
const RETRY_DELAY = "30 seconds";

const decodeHeaders = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

// Rate limits and failures leave the request held, as a sender's retry would.
const retryable = (status: number) => status === 429 || status >= 500;

/** Runs the webhook requests T3 Connect held for this environment, then acknowledges each. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const relay = yield* SpacetimeRelay.SpacetimeRelay;
    const deliver = yield* WebhookDelivery.make;
    // Retries wait in the layer's scope, so they end with it.
    const scope = yield* Effect.scope;

    // Requests being delivered or waiting to retry. A reconnect lists held
    // requests again, including these.
    const inFlight = new Set<bigint>();

    const attempt: (hook: HeldHook) => Effect.Effect<void> = Effect.fn("HeldWebhooks.handle")(
      function* (hook: HeldHook) {
        const receivedAt = hook.receivedAt.toDate();
        const delivered = yield* deliver({
          hookId: hook.hookId,
          token: hook.token,
          method: hook.method,
          query: hook.query,
          headers: Option.getOrElse(decodeHeaders(hook.headers), () => ({})),
          body: hook.body,
          relayDeliveryId: `held:${hook.id}`,
          receivedAt: receivedAt.toISOString(),
        });
        const now = yield* Clock.currentTimeMillis;
        if (retryable(delivered.status) && now - receivedAt.getTime() < HOLD_MILLIS) {
          yield* Effect.sleep(RETRY_DELAY).pipe(
            Effect.andThen(relay.heldHookPending(hook.id)),
            // Unlinking or the module's sweep may have dropped it meanwhile.
            Effect.flatMap((pending) =>
              pending ? attempt(hook) : Effect.sync(() => inFlight.delete(hook.id)),
            ),
            Effect.forkIn(scope),
          );
          return;
        }
        inFlight.delete(hook.id);
        yield* relay.ackHeldHook(hook.id);
      },
    );

    const handle = (hook: HeldHook) =>
      inFlight.has(hook.id)
        ? Effect.void
        : Effect.sync(() => inFlight.add(hook.id)).pipe(Effect.andThen(attempt(hook)));

    yield* relay.heldHooks.pipe(Stream.runForEach(handle), Effect.forkScoped);
  }),
);
