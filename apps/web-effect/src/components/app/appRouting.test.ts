import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  EnvironmentThreads,
  ThreadSyncError,
} from "@t3tools/client-runtime/state/threads";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { unlistedThreadStates, windowTitle } from "./appRouting.ts";

describe("windowTitle", () => {
  const base = { appName: "T3 Code", projectTitle: "acme", threadTitle: "Fix login" };

  it("names the project and thread, with the app only in a browser tab, as apps/web", () => {
    assert.strictEqual(windowTitle({ ...base, desktop: false }), "acme / Fix login - T3 Code");
    assert.strictEqual(windowTitle({ ...base, desktop: true }), "acme / Fix login");
    assert.strictEqual(windowTitle({ ...base, threadTitle: null, desktop: true }), "T3 Code");
  });

  it("leads with the thread's status, then thread, then project, for a screen reader", () => {
    assert.strictEqual(
      windowTitle({ ...base, screenReader: { threadStatus: "Working" }, desktop: false }),
      "Working: Fix login - acme - T3 Code",
    );
    assert.strictEqual(
      windowTitle({ ...base, screenReader: { threadStatus: null }, desktop: true }),
      "Fix login - acme",
    );
  });
});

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
