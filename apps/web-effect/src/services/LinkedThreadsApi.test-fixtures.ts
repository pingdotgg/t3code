import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { emptyLinkedThreadView, LinkedThreadsApi } from "./LinkedThreadsApi.ts";

/** Tests: a link that names `names` and reads no thread (each read waits on a missing thread). */
export const makeMemory = (names: ReadonlyMap<EnvironmentId, string> = new Map()) =>
  Layer.succeed(
    LinkedThreadsApi,
    LinkedThreadsApi.of({
      pairClient: Effect.fn("LinkedThreadsApi.pairClient")(function* () {
        return yield* Effect.succeed(null);
      }),
      names: Effect.succeed(names),
      follow: () =>
        Stream.concat(
          Stream.succeed({ ...emptyLinkedThreadView, error: { _tag: "ThreadMissing" } }),
          Stream.never,
        ),
    }),
  );

export const layerMemory = makeMemory();
