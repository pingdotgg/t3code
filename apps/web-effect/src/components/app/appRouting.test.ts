import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  EnvironmentThreads,
  ThreadSyncError,
} from "@t3tools/client-runtime/state/threads";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { unlistedThreadStates } from "./appRouting.ts";

describe("unlistedThreadStates", () => {
  it.effect("says an unlisted thread's load failed, and why, as apps/web (#49924)", () =>
    Effect.gen(function* () {
      const ref = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t-1") };
      const states = yield* unlistedThreadStates(ref).pipe(
        Stream.runCollect,
        Effect.provideService(
          EnvironmentThreads.EnvironmentThreads,
          EnvironmentThreads.EnvironmentThreads.of({
            changes: () =>
              Stream.make({
                ...EMPTY_ENVIRONMENT_THREAD_STATE,
                error: Option.some(new ThreadSyncError({ detail: "HTTP 500" })),
              }),
            loadEarlier: () => Effect.succeed({ _tag: "noop" as const }),
            reconcilePendingWork: () => Effect.void,
            saveLatestPage: () => Effect.void,
          }),
        ),
      );
      assert.deepStrictEqual(
        Array.from(states, ({ status, error }) => ({ status, error })),
        [{ status: "failed", error: "HTTP 500" }],
      );
    }),
  );
});
