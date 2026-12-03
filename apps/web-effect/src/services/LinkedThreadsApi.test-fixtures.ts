import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { type ThreadDetail } from "../model.ts";
import { LinkedThreadsApi } from "./LinkedThreadsApi.ts";

/** Tests: the linked threads in `threads`, read through this environment. */
export const makeMemory = (
  threads: Readonly<Record<string, ThreadDetail>> = {},
  names: ReadonlyMap<EnvironmentId, string> = new Map(),
) =>
  Layer.succeed(
    LinkedThreadsApi,
    LinkedThreadsApi.of({
      pairClient: Effect.fn("LinkedThreadsApi.pairClient")(function* () {
        return yield* Effect.succeed(null);
      }),
      names: Effect.succeed(names),
      follow: ({ threadId }) => {
        const detail = threads[threadId];
        return Stream.concat(
          Stream.succeed({
            detail: detail ?? null,
            working: false,
            error: detail === undefined ? { _tag: "ThreadMissing" } : null,
          }),
          Stream.never,
        );
      },
    }),
  );

export const layerMemory = makeMemory();
