import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { runWhenFibersWait, scheduleFiberTask, yieldToHostTimer } from "./hostYield.ts";

const NORMAL_PRIORITY = 3;

/** React Native's queue: tasks of one priority run in the order they came, and React renders there. */
function stubReactNativeHost() {
  const ran: Array<string> = [];
  const queue: Array<() => void> = [];
  const schedule = (priority: number, task: () => void) => {
    expect(priority).toBe(NORMAL_PRIORITY);
    queue.push(task);
  };
  vi.stubGlobal("nativeRuntimeScheduler", {
    unstable_NormalPriority: NORMAL_PRIORITY,
    unstable_scheduleCallback: schedule,
  });
  return {
    ran,
    render: () => schedule(NORMAL_PRIORITY, () => ran.push("render")),
    waiting: () => queue.length,
    runTurn: async () => {
      queue.shift()?.();
      // A turn ends once its microtasks have run.
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
    },
  };
}

describe("yields on React Native", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("gives a waiting render its turn once fibers that wake each other ran for a slice", async () => {
    const host = stubReactNativeHost();
    let now = 1_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const fiber = (wakes: number) => () => {
      host.ran.push("fiber");
      now += 3;
      if (wakes > 0) scheduleFiberTask(fiber(wakes - 1));
    };
    scheduleFiberTask(fiber(5));
    host.render();

    await host.runTurn();
    expect(host.ran).toEqual(["fiber", "fiber", "fiber"]);
    await host.runTurn();
    await host.runTurn();
    expect(host.ran).toEqual(["fiber", "fiber", "fiber", "render", "fiber", "fiber", "fiber"]);
  });

  it.effect("yields behind a render that already waits", () =>
    Effect.gen(function* () {
      const host = stubReactNativeHost();
      host.render();
      const fiber = yield* yieldToHostTimer.pipe(
        Effect.andThen(Effect.sync(() => host.ran.push("fiber"))),
        Effect.forkChild({ startImmediately: true }),
      );
      // A timer would run before the render.
      expect(host.waiting()).toBe(2);
      yield* Effect.promise(host.runTurn);
      yield* Effect.promise(host.runTurn);
      yield* Fiber.join(fiber);
      expect(host.ran).toEqual(["render", "fiber"]);
    }),
  );

  it("lets fibers go first for a bounded time only", () => {
    vi.useFakeTimers();
    const lowPriority: Array<() => void> = [];
    vi.stubGlobal("nativeRuntimeScheduler", {
      unstable_LowPriority: 4,
      unstable_scheduleCallback: (_priority: number, task: () => void) => lowPriority.push(task),
    });
    const task = vi.fn();
    runWhenFibersWait(task);
    // Fibers that stay busy keep the low-priority task waiting.
    vi.advanceTimersByTime(50);
    expect(task).toHaveBeenCalledOnce();
    lowPriority[0]!();
    expect(task).toHaveBeenCalledOnce();

    runWhenFibersWait(task);
    lowPriority[1]!();
    expect(task).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(50);
    expect(task).toHaveBeenCalledTimes(2);
  });
});
