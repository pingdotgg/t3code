import { afterEach, expect, it, vi } from "vite-plus/test";
import { keptDocuments } from "./keptDocuments";

afterEach(() => {
  vi.useRealTimers();
});

it("hands a kept document back once, closing it only when it is dropped", () => {
  vi.useFakeTimers();
  const close = vi.fn();
  const kept = keptDocuments<string>(close);
  kept.keep("alpha");
  expect(kept.take((value) => value === "beta")).toBeUndefined();
  expect(kept.take((value) => value === "alpha")).toBe("alpha");
  expect(kept.take((value) => value === "alpha")).toBeUndefined();
  vi.runAllTimers();
  expect(close).not.toHaveBeenCalled();
});

it("closes the oldest document past the limit and any left unopened for five minutes", () => {
  vi.useFakeTimers();
  const close = vi.fn();
  const kept = keptDocuments<string>(close);
  kept.keep("alpha");
  kept.keep("beta");
  kept.keep("gamma");
  expect(close).toHaveBeenCalledWith("alpha");
  vi.advanceTimersByTime(5 * 60_000);
  expect(close.mock.calls.map(([value]) => value)).toEqual(["alpha", "beta", "gamma"]);
  expect(kept.take(() => true)).toBeUndefined();
});
