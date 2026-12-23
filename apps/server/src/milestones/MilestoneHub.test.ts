import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as MilestoneHub from "./MilestoneHub.ts";

const settled = (
  id: string,
  options: { readonly child?: boolean; readonly project?: string; readonly at?: string } = {},
): MilestoneEvent => ({
  id: MilestoneId.make(id),
  type: "thread.run_settled",
  occurredAt: options.at ?? "2026-11-20T00:00:00.000Z",
  projectId: ProjectId.make(options.project ?? "project:a"),
  threadId: ThreadId.make(`thread:${id}`),
  parentThreadId: options.child === true ? ThreadId.make("thread:parent") : null,
  actor: { type: "agent" },
  isSubagentChild: options.child === true,
  runId: RunId.make(`run:${id}`),
  outcome: "completed",
});

it.effect("tells a follower that fell behind the subscriber backlog where its gap is", () =>
  Effect.gen(function* () {
    const hub = yield* MilestoneHub.MilestoneHub;
    const { items } = yield* hub.follow({ cursor: null });
    // Published before the follower reads, so the backlog drops the oldest.
    for (let index = 0; index < 300; index++) yield* hub.publish(settled(`e${index}`));

    const [gap, first] = yield* Stream.runCollect(Stream.take(items, 2));
    assert.strictEqual(gap?._tag, "Gap");
    assert.strictEqual(first?._tag === "Milestone" ? first.event.id : undefined, "e44");
  }).pipe(Effect.scoped, Effect.provide(MilestoneHub.layer)),
);

it.effect("ignores expired milestones excluded by filter when computing truncated", () =>
  Effect.gen(function* () {
    const hub = yield* MilestoneHub.MilestoneHub;
    const start = yield* hub.read({ cursor: null, limit: 10 });
    const old = "2026-11-20T00:00:00.000Z";
    const fresh = "2026-11-20T00:10:00.000Z";
    yield* hub.publish(settled("other-old", { project: "project:b", at: old }));
    yield* hub.publish(settled("mine-fresh", { project: "project:a", at: fresh }));
    yield* hub.publish(settled("tail-old", { project: "project:b", at: old }));
    yield* TestClock.setTime(Date.parse("2026-11-20T00:10:30.000Z"));

    const filter = { projectIds: [ProjectId.make("project:a")] };
    const page = yield* hub.read({ cursor: start.cursor, maxAgeMs: 60_000, filter, limit: 10 });
    const followed = yield* hub.follow({ cursor: start.cursor, maxAgeMs: 60_000, filter });
    assert.deepStrictEqual(
      page.events.map((entry) => entry.event.id),
      ["mine-fresh"],
    );
    assert.strictEqual(page.truncated, false);
    assert.strictEqual(followed.truncated, false);

    yield* hub.publish(settled("mine-old", { project: "project:a", at: old }));
    const afterExpired = yield* hub.read({
      cursor: page.cursor,
      maxAgeMs: 60_000,
      filter,
      limit: 10,
    });
    const followedExpired = yield* hub.follow({ cursor: page.cursor, maxAgeMs: 60_000, filter });
    assert.deepStrictEqual(afterExpired.events, []);
    assert.strictEqual(afterExpired.truncated, true);
    assert.strictEqual(followedExpired.truncated, true);
  }).pipe(Effect.scoped, Effect.provide(MilestoneHub.layer)),
);
