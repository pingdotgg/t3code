import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const { layerStores } = makePersistenceLayers();

it.effect.each([
  { kind: "regular fork", sideChat: false },
  { kind: "side chat", sideChat: true },
])("includes a recently completed $kind in relay catch-up", ({ sideChat }) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const cutoff = DateTime.makeUnsafe("2026-09-29T14:00:00.000Z");
    const now = DateTime.add(cutoff, { seconds: 1 });
    const parent = makeThread(ThreadId.make("parent"), cutoff);
    const child = makeThread(ThreadId.make("child"), now, {
      projectId: parent.projectId,
      lineage: {
        parentThreadId: parent.id,
        rootThreadId: parent.id,
        relationshipToParent: "fork",
        sideChat,
      },
    });
    yield* store.apply(threadCreatedEvent("create-parent", parent));
    yield* store.apply(threadCreatedEvent("create-child", child));
    yield* store.apply(
      runEvent("answer", "run.created", makeRun(child.id, RunId.make("run"), now)),
    );

    const live = yield* store.getAgentAwarenessSnapshot(child.id);
    const result = projectThreadAwarenessV2({
      environmentId: EnvironmentId.make("test"),
      project: { title: "Test" },
      thread: live.threads[0]!,
    });
    assert.equal(result?.phase, "completed");
    const catchUp = yield* store.getAgentAwarenessSnapshot(undefined, {
      completedAfter: DateTime.formatIso(cutoff),
    });
    assert.include(
      catchUp.threads.map((thread) => thread.id),
      child.id,
    );
  }).pipe(Effect.provide(layerStores)),
);
