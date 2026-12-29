import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createPermissionPoller } from "./usePermissionStatus";

describe("createPermissionPoller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks on subscribe and on every interval, publishing each result", async () => {
    const onChange = vi.fn();
    let granted = false;
    const check = vi.fn(async () => ({ screen: granted }));
    const poller = createPermissionPoller(check, { screen: false });
    const stop = poller.subscribe(onChange);

    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    granted = true;
    await vi.advanceTimersByTimeAsync(1500);
    expect(check).toHaveBeenCalledTimes(2);
    expect(poller.getSnapshot()).toEqual({ status: { screen: true }, error: null, checked: true });
    expect(onChange).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(check).toHaveBeenCalledTimes(2);
  });
});
