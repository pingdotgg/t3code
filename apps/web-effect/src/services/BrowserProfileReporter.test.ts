import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { type ProfileReport, runProfileReports } from "./BrowserProfileReporter.ts";

const first = EnvironmentId.make("environment-1");
const second = EnvironmentId.make("environment-2");
const input = (recordingFrameRate: ProfileReport["recordingFrameRate"]): ProfileReport => ({
  profiles: DEFAULT_CLIENT_SETTINGS.browserProfiles,
  defaultProfileId: DEFAULT_CLIENT_SETTINGS.browserDefaultProfileId,
  recordingFrameRate,
});

it.effect(
  "reports each server browser once per session and settings, and again after a failure",
  () =>
    Effect.gen(function* () {
      const initial = input(60);
      const updated = input(30);
      const targets = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, number>>(
        new Map([[first, 1]]),
      );
      const settings = yield* SubscriptionRef.make(initial);
      const sent = yield* Queue.unbounded<string>();
      let failing: EnvironmentId | null = null;
      yield* runProfileReports({
        targets: SubscriptionRef.changes(targets),
        input: SubscriptionRef.changes(settings),
        send: (environmentId, report) =>
          Queue.offer(sent, `${environmentId}@${report.recordingFrameRate}`).pipe(
            Effect.andThen(environmentId === failing ? Effect.fail("unreachable") : Effect.void),
          ),
      }).pipe(Effect.forkScoped);
      const next = Queue.take(sent);

      assert.strictEqual(yield* next, "environment-1@60");
      // Another environment joins: only it is reported.
      yield* SubscriptionRef.set(
        targets,
        new Map([
          [first, 1],
          [second, 1],
        ]),
      );
      assert.strictEqual(yield* next, "environment-2@60");
      // A reconnect is a new session, which has forgotten the profiles.
      yield* SubscriptionRef.set(
        targets,
        new Map([
          [first, 2],
          [second, 1],
        ]),
      );
      assert.strictEqual(yield* next, "environment-1@60");

      failing = second;
      yield* SubscriptionRef.set(settings, updated);
      assert.deepStrictEqual([yield* next, yield* next], ["environment-1@30", "environment-2@30"]);
      failing = null;
      // The same targets again: only the failed report goes out once more.
      yield* SubscriptionRef.set(
        targets,
        new Map([
          [first, 2],
          [second, 1],
        ]),
      );
      assert.strictEqual(yield* next, "environment-2@30");
      // A target that leaves and comes back is reported again.
      yield* SubscriptionRef.set(targets, new Map([[second, 1]]));
      yield* SubscriptionRef.set(
        targets,
        new Map([
          [first, 2],
          [second, 1],
        ]),
      );
      assert.strictEqual(yield* next, "environment-1@30");
      assert.strictEqual(yield* Queue.size(sent), 0);
    }),
);
