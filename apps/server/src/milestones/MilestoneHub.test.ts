import { assert, it } from "@effect/vitest";
import { type MilestoneEvent, MilestoneId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as MilestoneHub from "./MilestoneHub.ts";

const settled = (
  id: string,
  options: { readonly child?: boolean; readonly project?: string } = {},
): MilestoneEvent => ({
  id: MilestoneId.make(id),
  type: "thread.run_settled",
  occurredAt: "2026-11-20T00:00:00.000Z",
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

it.effect("treats a malformed cursor of this server as one it never issued", () =>
  Effect.gen(function* () {
    const hub = yield* MilestoneHub.MilestoneHub;
    const [epoch] = (yield* hub.read({ cursor: null, limit: 1 })).cursor.split(".");
    yield* hub.publish(settled("a"));
    yield* hub.publish(settled("b"));

    const page = yield* hub.read({ cursor: `${epoch}.1e0`, limit: 10 });
    assert.deepStrictEqual(
      { ids: page.events.map(({ event }) => event.id), truncated: page.truncated },
      { ids: ["a", "b"], truncated: true },
    );
    assert.isFalse((yield* hub.read({ cursor: `${epoch}.0`, limit: 10 })).truncated);
  }).pipe(Effect.provide(MilestoneHub.layer)),
);
