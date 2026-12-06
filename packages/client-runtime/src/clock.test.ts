import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  deadlineStore,
  lastServerRoundTripMs,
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

  it("leaves clocks that agree within the round trip unshifted", () => {
    const environmentId = EnvironmentId.make("synced");
    recordServerClock(environmentId, {
      serverTimeMs: 5_000,
      requestedAtMs: 1_000,
      receivedAtMs: 9_000,
    });
    expect(toServerClock(environmentId, 12_345)).toBe(12_345);
    expect(lastServerRoundTripMs(environmentId)).toBe(8_000);
    recordServerClock(environmentId, {
      serverTimeMs: undefined,
      requestedAtMs: 10_000,
      receivedAtMs: 10_050,
    });
    expect(lastServerRoundTripMs(environmentId)).toBe(50);
    expect(toServerClock(environmentId, 12_345)).toBe(12_345);
  });
});
