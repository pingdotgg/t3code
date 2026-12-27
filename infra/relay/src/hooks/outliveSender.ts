import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/**
 * Finishes `handle` even if the sender disconnects: Cloudflare then cancels everything
 * except work registered with `waitUntil`, which would drop the webhook.
 */
export const outliveSender = Effect.fnUntraced(function* <A, E, R>(handle: Effect.Effect<A, E, R>) {
  const response = yield* Deferred.make<A, E>();
  yield* Cloudflare.Workers.waitUntil(Deferred.into(handle, response));
  return yield* Deferred.await(response);
});
