import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { responsePayloadsAsync } from "./mcpResponsePayloadsRuntime.ts";

export function responsePayloads<E>(
  response: Response,
  onError: (cause: unknown) => E,
): Stream.Stream<unknown, E> {
  return Stream.unwrap(
    Effect.acquireRelease(
      Effect.sync(() => {
        const controller = new AbortController();
        return { controller, payloads: responsePayloadsAsync(response, controller.signal) };
      }),
      ({ controller, payloads }) =>
        Effect.promise(async () => {
          controller.abort();
          await payloads.return(undefined);
        }),
    ).pipe(Effect.map(({ payloads }) => Stream.fromAsyncIterable(payloads, onError))),
  );
}
