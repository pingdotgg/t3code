import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  type ProfileReport,
  type ReportedProfiles,
  runProfileReports,
  takeDueProfileReports,
} from "./BrowserProfileReporter.ts";

const first = EnvironmentId.make("environment-1");
const second = EnvironmentId.make("environment-2");
const input = (recordingFrameRate: ProfileReport["recordingFrameRate"]): ProfileReport => ({
  profiles: DEFAULT_CLIENT_SETTINGS.browserProfiles,
  defaultProfileId: DEFAULT_CLIENT_SETTINGS.browserDefaultProfileId,
  recordingFrameRate,
  defaultViewport: undefined,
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

it("skips profile lists that are equal by content and reports any change, as apps/web (#61775)", () => {
  const reported: ReportedProfiles = new Map();
  const targets = new Map([[first, 1]]);
  const work = { id: "work", name: "Work", kind: "persistent" } as const;
  const personal = { id: "personal", name: "Personal", kind: "incognito" } as const;
  const report = (profiles: ProfileReport["profiles"]): ProfileReport => ({
    profiles,
    defaultProfileId: "default",
    recordingFrameRate: 30,
    defaultViewport: { _tag: "fill" },
  });
  assert.lengthOf(takeDueProfileReports(reported, targets, report([work, personal])), 1);
  assert.deepStrictEqual(
    takeDueProfileReports(reported, targets, report([{ ...work }, { ...personal }])),
    [],
  );
  assert.lengthOf(takeDueProfileReports(reported, targets, report([personal, work])), 1);
  assert.lengthOf(
    takeDueProfileReports(reported, targets, report([personal, { ...work, kind: "incognito" }])),
    1,
  );
  // A changed agent-tab viewport is reported once.
  const sized = (width: number): ProfileReport => ({
    ...report([]),
    defaultViewport: { _tag: "freeform", width, height: 900 },
  });
  assert.lengthOf(takeDueProfileReports(reported, targets, sized(1440)), 1);
  assert.deepStrictEqual(takeDueProfileReports(reported, targets, sized(1440)), []);
  assert.lengthOf(takeDueProfileReports(reported, targets, sized(1280)), 1);
});
