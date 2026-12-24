import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { type ClientError, ClientErrors } from "../src/services/ClientErrors.ts";

/** Raises errors the window did not catch, as the browser's `error` and `unhandledrejection` do. */
export class FakeClientErrors extends Context.Service<
  FakeClientErrors,
  { readonly raise: (error: ClientError) => Effect.Effect<void> }
>()("@t3tools/web-effect/testkit/FakeClientErrors") {}

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const raised = yield* PubSub.unbounded<ClientError>();
    return Context.make(ClientErrors, ClientErrors.of({ errors: Stream.fromPubSub(raised) })).pipe(
      Context.add(
        FakeClientErrors,
        FakeClientErrors.of({
          raise: (error) => PubSub.publish(raised, error).pipe(Effect.asVoid),
        }),
      ),
    );
  }),
);
