import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as LauncherWatch from "./launcherWatch.ts";

const launcherPid = 4100;
// Orphans are adopted by init or a subreaper, so the new parent is not always 1.
const subreaperPid = 1800;

const watch = (getParentPid: () => number, platform: NodeJS.Platform, startPid = launcherPid) =>
  LauncherWatch.awaitLauncherLoss({ launcherPid: startPid, getParentPid }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
  );

it.effect("notices a launcher that was already gone when the watch began", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(watch(() => subreaperPid, "linux"));
    yield* Effect.yieldNow;
    yield* Fiber.join(fiber);
  }),
);

it.effect("exits when shutdown after launcher loss outlasts the grace period", () =>
  Effect.gen(function* () {
    let exits = 0;
    const cleanupDone = yield* Deferred.make<void>();
    const stuckCleanup = Effect.never.pipe(Effect.onInterrupt(() => Deferred.await(cleanupDone)));
    const fiber = yield* Effect.forkChild(
      LauncherWatch.stopOnLauncherLoss(stuckCleanup, {
        launcherPid,
        getParentPid: () => subreaperPid,
        shutdownGrace: "5 seconds",
        exit: () => void exits++,
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );
    yield* Effect.yieldNow;
    yield* TestClock.adjust("4 seconds");
    assert.strictEqual(exits, 0);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(exits, 1);
    yield* Deferred.succeed(cleanupDone, undefined);
    yield* Fiber.await(fiber);
  }),
);

it.effect("stops a non-detached backend when its launcher exits", () =>
  Effect.gen(function* () {
    let currentParentPid = launcherPid;
    let exits = 0;
    const interrupted = yield* Ref.make(false);
    const run = Effect.never.pipe(Effect.onInterrupt(() => Ref.set(interrupted, true)));

    const fiber = yield* Effect.forkChild(
      LauncherWatch.stopOnLauncherLoss(run, {
        launcherPid,
        getParentPid: () => currentParentPid,
        shutdownGrace: "5 seconds",
        exit: () => void exits++,
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    yield* Effect.yieldNow;
    yield* TestClock.adjust("4 seconds");
    assert.isFalse(yield* Ref.get(interrupted));

    currentParentPid = subreaperPid;
    yield* TestClock.adjust("2 seconds");
    const exit = yield* Fiber.await(fiber);
    assert.isTrue(Exit.hasInterrupts(exit));
    assert.isTrue(yield* Ref.get(interrupted));
    assert.strictEqual(exits, 0);
  }).pipe(Effect.provide(LauncherWatch.layer)),
);

it.effect("keeps a detached backend alive when its launcher exits", () =>
  Effect.gen(function* () {
    const launcherWatch = yield* LauncherWatch.LauncherWatch;
    let currentParentPid = launcherPid;
    let exits = 0;
    const interrupted = yield* Ref.make(false);
    const done = yield* Deferred.make<string>();
    const run = Deferred.await(done).pipe(Effect.onInterrupt(() => Ref.set(interrupted, true)));

    const fiber = yield* Effect.forkChild(
      LauncherWatch.stopOnLauncherLoss(run, {
        launcherPid,
        getParentPid: () => currentParentPid,
        shutdownGrace: "5 seconds",
        exit: () => void exits++,
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    yield* Effect.yieldNow;
    yield* launcherWatch.setDetached(true);
    currentParentPid = subreaperPid;
    // Advance well past both the poll interval and the shutdown grace period.
    yield* TestClock.adjust("20 seconds");

    assert.isFalse(yield* Ref.get(interrupted));
    assert.strictEqual(exits, 0);

    yield* Deferred.succeed(done, "survived");
    assert.strictEqual(yield* Fiber.join(fiber), "survived");
  }).pipe(Effect.provide(LauncherWatch.layer)),
);

it.effect("stops the backend on launcher loss if detachment is cancelled before exit", () =>
  Effect.gen(function* () {
    const launcherWatch = yield* LauncherWatch.LauncherWatch;
    let currentParentPid = launcherPid;
    const interrupted = yield* Ref.make(false);
    const run = Effect.never.pipe(Effect.onInterrupt(() => Ref.set(interrupted, true)));

    const fiber = yield* Effect.forkChild(
      LauncherWatch.stopOnLauncherLoss(run, {
        launcherPid,
        getParentPid: () => currentParentPid,
        shutdownGrace: "5 seconds",
        exit: () => {},
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    yield* Effect.yieldNow;
    yield* launcherWatch.setDetached(true);
    yield* TestClock.adjust("2 seconds");
    yield* launcherWatch.setDetached(false);

    currentParentPid = subreaperPid;
    yield* TestClock.adjust("2 seconds");
    const exit = yield* Fiber.await(fiber);
    assert.isTrue(Exit.hasInterrupts(exit));
    assert.isTrue(yield* Ref.get(interrupted));
  }).pipe(Effect.provide(LauncherWatch.layer)),
);
