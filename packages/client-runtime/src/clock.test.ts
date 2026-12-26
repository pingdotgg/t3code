import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  deadlineStore,
  durationClock,
  recordServerClock,
  secondTick,
  toServerClock,
} from "./clock.ts";

describe("deadlineStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips once at the deadline and notifies every subscriber from one timer", () => {
    vi.useFakeTimers({ now: 10_000 });
    const store = deadlineStore(10_500);
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = store.subscribe(first);
    const unsubscribeSecond = deadlineStore(10_500).subscribe(second);
    expect(vi.getTimerCount()).toBe(1);
    expect(store.getSnapshot()).toBe(false);

    vi.advanceTimersByTime(499);
    expect(store.getSnapshot()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(store.getSnapshot()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribeFirst();
    unsubscribeSecond();
  });

  it("passes within a minute of waking when the deadline came due while the computer slept", () => {
    const HOUR = 3_600_000;
    vi.useFakeTimers({ now: 0 });
    const listeners = [15, 16, 48].map((hours) => {
      const listener = vi.fn();
      onTestFinished(deadlineStore(hours * HOUR).subscribe(listener));
      return listener;
    });
    const armedTimers = vi.getTimerCount();
    vi.advanceTimersByTime(HOUR);
    expect(listeners.map((listener) => listener.mock.calls.length)).toEqual([0, 0, 0]);

    // Sleep moves the wall clock and leaves timers where they were.
    vi.setSystemTime(17 * HOUR);
    vi.advanceTimersByTime(60_000);
    expect(listeners.map((listener) => listener.mock.calls.length)).toEqual([1, 1, 0]);
    // Many snoozed threads must not wake the computer on a timer each.
    expect(armedTimers).toBe(1);
  });
});

describe("secondTick", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("advances on wall-clock second boundaries", () => {
    vi.useFakeTimers({ now: 5_250 });
    const listener = vi.fn();
    const unsubscribe = secondTick.subscribe(listener);
    expect(secondTick.getSnapshot()).toBe(5_000);
    vi.advanceTimersByTime(749);
    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(secondTick.getSnapshot()).toBe(6_000);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("server clock", () => {
  const HOUR = 3_600_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["ahead", HOUR],
    ["behind", -HOUR],
  ])("times a duration the host started while its clock runs %s", (name, skewMs) => {
    const now = 10 * HOUR;
    vi.useFakeTimers({ now });
    const environmentId = EnvironmentId.make(`duration-${name}`);
    const startedAtMs = now + skewMs;
    recordServerClock(environmentId, {
      serverTimeMs: startedAtMs,
      requestedAtMs: now,
      receivedAtMs: now,
    });
    const clock = durationClock(environmentId, startedAtMs);
    const elapsedMs = () => clock.getSnapshot() - startedAtMs;
    const listener = vi.fn();
    const unsubscribe = clock.subscribe(listener);

    vi.advanceTimersByTime(300);
    expect(elapsedMs()).toBe(300);
    expect(listener).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(9_700);
    expect(elapsedMs()).toBe(10_000);
    listener.mockClear();
    vi.advanceTimersByTime(2_500);
    expect(elapsedMs()).toBe(12_000);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("counts from a host clock running ahead, minus only the reply's latency", () => {
    const environmentId = EnvironmentId.make("ahead");
    recordServerClock(environmentId, {
      serverTimeMs: HOUR + 1_000,
      requestedAtMs: 900,
      receivedAtMs: 1_050,
    });
    expect(toServerClock(environmentId, 2_050)).toBe(HOUR + 2_000);
  });

  it("counts from a host clock running behind, minus only the request's latency", () => {
    const environmentId = EnvironmentId.make("behind");
    recordServerClock(environmentId, {
      serverTimeMs: 1_000,
      requestedAtMs: HOUR + 900,
      receivedAtMs: HOUR + 1_050,
    });
    expect(toServerClock(environmentId, HOUR + 1_900)).toBe(2_000);
  });
});
