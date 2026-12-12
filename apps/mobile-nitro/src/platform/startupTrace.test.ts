import { afterEach, describe, expect, it, vi } from "@effect/vitest";

describe("onLiveThreadShellDrawn", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("holds its listeners until the frame after the live thread list was submitted", async () => {
    const frames: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback));
    const trace = await import("./startupTrace.ts");
    const started = vi.fn();
    trace.onLiveThreadShellDrawn(started);

    trace.markLiveThreadShellSubmitted();
    // Still inside the commit that submits the rows: starting work here delays their frame.
    expect(started).not.toHaveBeenCalled();

    for (const frame of frames) frame();
    expect(started).toHaveBeenCalledTimes(1);

    const late = vi.fn();
    trace.onLiveThreadShellDrawn(late);
    expect(late).toHaveBeenCalledTimes(1);
  });
});
