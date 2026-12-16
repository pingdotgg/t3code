import { expect, it } from "vite-plus/test";

import {
  LOADING_DELAY_MS,
  MIN_LOADING_VISIBLE_MS,
  SUCCESS_TIMEOUT_MS,
  runDelayedProgressToast,
  type DelayedToastTimers,
} from "./copyImageToast";

interface ScheduledTimer {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
  cancelled: boolean;
}

function createFakeScheduler() {
  let now = 0;
  let nextId = 1;
  const scheduled: ScheduledTimer[] = [];

  const timers: DelayedToastTimers = {
    now: () => now,
    setTimeout: (callback, delayMs) => {
      const entry: ScheduledTimer = {
        id: nextId,
        at: now + Math.max(0, delayMs),
        callback,
        cancelled: false,
      };
      nextId += 1;
      scheduled.push(entry);
      return entry.id;
    },
    clearTimeout: (handle) => {
      const entry = scheduled.find((candidate) => candidate.id === handle);
      if (entry) entry.cancelled = true;
    },
  };

  const nextDue = (limit: number): ScheduledTimer | undefined => {
    let best: ScheduledTimer | undefined;
    for (const entry of scheduled) {
      if (entry.cancelled || entry.at > limit) continue;
      if (
        best === undefined ||
        entry.at < best.at ||
        (entry.at === best.at && entry.id < best.id)
      ) {
        best = entry;
      }
    }
    return best;
  };

  const flushMicrotasks = async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  };

  const runDueThrough = async (limit: number) => {
    for (;;) {
      const entry = nextDue(limit);
      if (!entry) {
        now = Math.max(now, limit);
        return;
      }
      now = entry.at;
      scheduled.splice(scheduled.indexOf(entry), 1);
      entry.callback();
      await flushMicrotasks();
    }
  };

  const activeTimerCount = () => scheduled.filter((entry) => !entry.cancelled).length;

  return { timers, runDueThrough, activeTimerCount };
}

function createPrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const BOUNDARY_DURATIONS = [0, 1, 149, 150, 151, 449, 450, 451, 1999, 2000];

it("uses the production copy-image toast timing constants", () => {
  expect(LOADING_DELAY_MS).toBe(150);
  expect(MIN_LOADING_VISIBLE_MS).toBe(300);
  expect(SUCCESS_TIMEOUT_MS).toBe(3000);
});

it("delays loading, holds it briefly, and never fires callbacks after settling", async () => {
  const random = createPrng(0x5eed1234);
  const caseCount = 300;

  for (let caseIndex = 0; caseIndex < caseCount; caseIndex += 1) {
    const duration =
      caseIndex < BOUNDARY_DURATIONS.length
        ? BOUNDARY_DURATIONS[caseIndex]!
        : Math.floor(random() * 2001);
    const shouldFail =
      caseIndex < BOUNDARY_DURATIONS.length ? caseIndex % 2 === 1 : random() < 0.35;

    const scheduler = createFakeScheduler();
    const events: Array<{ readonly type: "loading" | "success"; readonly at: number }> = [];
    const taskValue = `value-${caseIndex}`;
    const failure = new Error(`failure-${caseIndex}`);
    let taskCalls = 0;
    let resolveTask!: (value: string) => void;
    let rejectTask!: (error: Error) => void;
    const taskPromise = new Promise<string>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });

    const finished = runDelayedProgressToast(
      () => {
        taskCalls += 1;
        return taskPromise;
      },
      {
        onLoading: () => events.push({ type: "loading", at: scheduler.timers.now() }),
        onSuccess: () => events.push({ type: "success", at: scheduler.timers.now() }),
        timers: scheduler.timers,
      },
    );

    expect(taskCalls).toBe(1);

    let outcome:
      | { readonly ok: true; readonly value: string }
      | { readonly ok: false; readonly error: unknown }
      | undefined;
    const observed = finished.then(
      (value) => {
        outcome = { ok: true, value };
      },
      (error) => {
        outcome = { ok: false, error };
      },
    );

    scheduler.timers.setTimeout(() => {
      if (shouldFail) rejectTask(failure);
      else resolveTask(taskValue);
    }, duration);

    await scheduler.runDueThrough(duration);
    if (shouldFail) {
      expect(scheduler.activeTimerCount()).toBe(0);
    }
    const limit = Math.max(duration, LOADING_DELAY_MS + MIN_LOADING_VISIBLE_MS) + 1000;
    await scheduler.runDueThrough(limit);
    await observed;

    expect(taskCalls).toBe(1);
    expect(scheduler.activeTimerCount()).toBe(0);

    const loadingEvents = events.filter((event) => event.type === "loading");
    const successEvents = events.filter((event) => event.type === "success");
    const loadingExpected = duration >= LOADING_DELAY_MS;

    expect(loadingEvents.length).toBe(loadingExpected ? 1 : 0);
    if (loadingExpected) {
      expect(loadingEvents[0]!.at).toBe(LOADING_DELAY_MS);
    }

    if (shouldFail) {
      expect(successEvents).toHaveLength(0);
      expect(outcome).toEqual({ ok: false, error: failure });
      expect(events.map((event) => event.type)).toEqual(loadingExpected ? ["loading"] : []);
    } else {
      expect(successEvents).toHaveLength(1);
      expect(outcome).toEqual({ ok: true, value: taskValue });
      const expectedSuccessAt = loadingExpected
        ? Math.max(duration, loadingEvents[0]!.at + MIN_LOADING_VISIBLE_MS)
        : duration;
      expect(successEvents[0]!.at).toBe(expectedSuccessAt);
      expect(events.map((event) => event.type)).toEqual(
        loadingExpected ? ["loading", "success"] : ["success"],
      );
    }
  }
});

it("stops emitting callbacks once a newer run supersedes it", async () => {
  const runWithSupersede = async (duration: number, supersedeAt: number) => {
    const scheduler = createFakeScheduler();
    const events: Array<{ readonly type: "loading" | "success"; readonly at: number }> = [];
    let current = true;
    let resolveTask!: (value: string) => void;
    const taskPromise = new Promise<string>((resolve) => {
      resolveTask = resolve;
    });
    const finished = runDelayedProgressToast(() => taskPromise, {
      isCurrent: () => current,
      onLoading: () => events.push({ type: "loading", at: scheduler.timers.now() }),
      onSuccess: () => events.push({ type: "success", at: scheduler.timers.now() }),
      timers: scheduler.timers,
    });
    const observed = finished.then((value) => value);
    scheduler.timers.setTimeout(() => resolveTask("value"), duration);
    scheduler.timers.setTimeout(() => {
      current = false;
    }, supersedeAt);
    await scheduler.runDueThrough(
      Math.max(duration, supersedeAt, LOADING_DELAY_MS + MIN_LOADING_VISIBLE_MS) + 1000,
    );
    await expect(observed).resolves.toBe("value");
    expect(scheduler.activeTimerCount()).toBe(0);
    return events;
  };

  expect(await runWithSupersede(400, 50)).toEqual([]);
  expect(await runWithSupersede(250, 200)).toEqual([{ type: "loading", at: LOADING_DELAY_MS }]);
  expect(await runWithSupersede(160, 200)).toEqual([{ type: "loading", at: LOADING_DELAY_MS }]);

  const random = createPrng(0x5eed5678);
  for (let caseIndex = 0; caseIndex < 150; caseIndex += 1) {
    const duration = Math.floor(random() * 1500);
    const supersedeAt = Math.floor(random() * 2000);
    const events = await runWithSupersede(duration, supersedeAt);
    if (supersedeAt < LOADING_DELAY_MS) {
      expect(events.some((event) => event.type === "loading")).toBe(false);
    }
    if (supersedeAt < duration) {
      expect(events.some((event) => event.type === "success")).toBe(false);
    }
    expect(events.every((event) => event.at <= supersedeAt)).toBe(true);
    expect(["", "loading", "success", "loading,success"]).toContain(
      events.map((event) => event.type).join(","),
    );
  }
});
