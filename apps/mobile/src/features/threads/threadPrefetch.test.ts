import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ AppState: {} }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../../state/threads", () => ({
  environmentThreads: {},
  steadyNavigationThreadShellsAtom: {},
}));

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { createThreadPrefetcher, PREFETCH_THREAD_COUNT } from "./threadPrefetch";

const thread = (id: string, updatedAt = "2026-12-01T08:00:00.000Z") =>
  ({ environmentId: "env", id, updatedAt }) as unknown as EnvironmentThreadShell;

describe("createThreadPrefetcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads the top threads one at a time and skips ones still fresh", async () => {
    let threads = Array.from({ length: PREFETCH_THREAD_COUNT + 2 }, (_, index) =>
      thread(`t${index}`),
    );
    const loads: string[] = [];
    let inFlight = 0;
    const prefetcher = createThreadPrefetcher({
      topThreads: () => threads,
      load: async (next) => {
        inFlight += 1;
        expect(inFlight).toBe(1);
        loads.push(String(next.id));
        await Promise.resolve();
        inFlight -= 1;
      },
      canRun: () => true,
      startDelayMs: 10,
      gapMs: 5,
    });

    prefetcher.schedule();
    await vi.runAllTimersAsync();
    expect(loads).toEqual(threads.slice(0, PREFETCH_THREAD_COUNT).map((entry) => entry.id));

    // Only the thread that changed since loads again.
    threads = [thread("t0", "2026-12-01T09:00:00.000Z"), ...threads.slice(1)];
    loads.length = 0;
    prefetcher.schedule();
    await vi.runAllTimersAsync();
    expect(loads).toEqual(["t0"]);
    prefetcher.dispose();
  });

  it("stops while the app is in the background and runs one more pass when asked mid-pass", async () => {
    let active = true;
    const loads: string[] = [];
    let threads = [thread("a"), thread("b")];
    const prefetcher = createThreadPrefetcher({
      topThreads: () => threads,
      load: async (next) => {
        loads.push(String(next.id));
        if (next.id === "a") {
          active = false;
          threads = [thread("a"), thread("b"), thread("c")];
        }
      },
      canRun: () => active,
      startDelayMs: 10,
      gapMs: 5,
    });

    prefetcher.schedule();
    await vi.runAllTimersAsync();
    expect(loads).toEqual(["a"]);

    active = true;
    prefetcher.schedule();
    await vi.advanceTimersByTimeAsync(10);
    prefetcher.schedule();
    await vi.runAllTimersAsync();
    expect(loads).toEqual(["a", "b", "c"]);
    prefetcher.dispose();
  });
});
