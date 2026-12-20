import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { scheduleUsageRefresh } from "./usageSchedule";

const visibility = Object.assign(new EventTarget(), { hidden: false });
const browser = new EventTarget();

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  visibility.hidden = false;
  vi.stubGlobal("document", visibility);
  vi.stubGlobal("window", browser);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("coalesces reset wakeups, retries throttled checks and waits for confirmation", async () => {
  const id = EnvironmentId.make("schedule");
  const request = vi.fn(async () => true);
  const check = vi.fn(async () => (await refreshUsageLimits(id, request, true)) !== undefined);
  const at = 60_000;
  const targets = new Map([
    [
      id,
      new Map([
        ["account/session/" + at, at],
        ["account/weekly/" + at, at],
      ]),
    ],
  ]);
  const schedule = scheduleUsageRefresh(() => targets, check);
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
    schedule.update();
    browser.dispatchEvent(new Event("focus"));
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(request).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    schedule.dispose();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("skips hidden or disconnected targets, retries failure and removes listeners", async () => {
  const id = EnvironmentId.make("remote");
  const targets = new Map([[id, new Map<string, number>()]]);
  const refresh = vi
    .fn(async (_id: EnvironmentId) => true)
    .mockRejectedValueOnce(new Error("offline"));
  visibility.hidden = true;
  const schedule = scheduleUsageRefresh(() => targets, refresh);
  expect(refresh).not.toHaveBeenCalled();
  visibility.hidden = false;
  visibility.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(300_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  targets.clear();
  schedule.update();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  targets.set(id, new Map());
  schedule.update();
  expect(refresh).toHaveBeenCalledTimes(3);
  schedule.dispose();
  browser.dispatchEvent(new Event("focus"));
  visibility.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});
