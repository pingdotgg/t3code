import { expect, it, vi } from "vite-plus/test";

import { makeMacCommandReleaseWatcher } from "./MacCommandRelease.ts";

const native = vi.hoisted(() => ({
  load: vi.fn<() => bigint>(),
  open: vi.fn(),
}));

vi.mock("ffi-rs", () => ({ ...native, DataType: { BigInt: 16, I32: 1 } }));

it("samples only during a tracked Command hold and stops at release or cancellation", async () => {
  vi.useFakeTimers();
  native.load.mockReset().mockReturnValueOnce(0x0010_0000n).mockReturnValue(0n);
  const reset = vi.fn();
  const failed = vi.fn();
  const watcher = makeMacCommandReleaseWatcher(reset, failed);
  try {
    expect(vi.getTimerCount()).toBe(0);
    watcher.start();
    watcher.start();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersToNextTimerAsync();
    await vi.dynamicImportSettled();
    expect(native.load).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();

    await vi.advanceTimersToNextTimerAsync();
    expect(reset).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(failed).not.toHaveBeenCalled();

    watcher.start();
    watcher.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(native.load).toHaveBeenCalledTimes(2);
  } finally {
    watcher.stop();
    vi.useRealTimers();
  }
});
