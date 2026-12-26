import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as TestHost from "effect/ui/testing/TestHost";

import { makePlayApp, PlayServers } from "../../testkit/PlayApp.ts";
import { LinkedThreadsApi } from "./LinkedThreadsApi.ts";
import { OnboardingApi } from "./OnboardingApi.ts";

// What reads ask for on the wire: compact items and deduped bodies keep a thread's bytes down.

it.effect(
  "a linked thread asks its environment for compact items, deduped bodies and text deltas",
  () =>
    Effect.gen(function* () {
      const api = yield* LinkedThreadsApi;
      const follows = (yield* PlayServers).primary.connections.linkedThreadFollows.payloads;
      const reading = yield* Effect.forkChild(
        Stream.runDrain(
          api.follow({
            linkedEnvironmentId: EnvironmentId.make("linked"),
            threadId: ThreadId.make("thread-1"),
            previous: null,
          }),
        ),
      );
      yield* TestHost.settle;
      yield* Fiber.interrupt(reading);
      assert.deepStrictEqual(follows, [
        {
          environmentId: EnvironmentId.make("linked"),
          threadId: ThreadId.make("thread-1"),
          // A first read retains no snapshot, so the environment sends one.
          ifSnapshotMatches: null,
          acceptCompactTurnItems: true,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
          acceptCompactItemBodies: true,
        },
      ]);
    }).pipe(Effect.provide(makePlayApp())),
);

it.effect("the guest page reads compact ids, turn items and deduped bodies", () =>
  Effect.gen(function* () {
    const api = yield* OnboardingApi;
    const guests = (yield* PlayServers).primary.guests;
    const shareId = GuestShareId.make("share");
    yield* api.guestHistory({ shareId, cursor: "c" }).pipe(Effect.ignore);
    const reading = yield* Effect.forkChild(Stream.runDrain(api.guestStream(shareId)));
    yield* TestClock.adjust("1 second");
    yield* Fiber.interrupt(reading);
    assert.include(guests.streams[0]?.url.search, "compactTurnItems=1&dedupeBodies=1&compactIds=1");
    assert.include(guests.histories[0]?.url.search, "compactIds=1");
  }).pipe(Effect.provide(makePlayApp())),
);
