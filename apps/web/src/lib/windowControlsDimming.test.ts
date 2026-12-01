import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { holdDimmedWindowControls, resetDimmedWindowControls } from "./windowControlsDimming";

const setWindowControlsDimmed = vi.fn(async () => {});

function setup() {
  vi.stubGlobal("window", { desktopBridge: { setWindowControlsDimmed } });
  resetDimmedWindowControls();
  setWindowControlsDimmed.mockClear();
}

afterEach(() => {
  resetDimmedWindowControls();
  vi.unstubAllGlobals();
});

describe("windowControlsDimming", () => {
  it("mutes the native caption buttons until the layer releases", () => {
    setup();

    const release = holdDimmedWindowControls();
    expect(setWindowControlsDimmed).toHaveBeenCalledTimes(1);
    expect(setWindowControlsDimmed).toHaveBeenCalledWith(true);

    release();
    expect(setWindowControlsDimmed).toHaveBeenCalledTimes(2);
    expect(setWindowControlsDimmed).toHaveBeenLastCalledWith(false);
  });

  it("keeps the buttons muted while a nested layer is still open", () => {
    setup();

    const outer = holdDimmedWindowControls();
    const inner = holdDimmedWindowControls();
    expect(setWindowControlsDimmed).toHaveBeenCalledTimes(1);

    inner();
    expect(setWindowControlsDimmed).toHaveBeenCalledTimes(1);

    outer();
    expect(setWindowControlsDimmed).toHaveBeenLastCalledWith(false);
  });

  it("releases once even when a layer releases twice", () => {
    setup();

    const release = holdDimmedWindowControls();
    release();
    release();

    expect(setWindowControlsDimmed).toHaveBeenCalledTimes(2);
    expect(setWindowControlsDimmed).toHaveBeenLastCalledWith(false);
  });

  it("clears the stale state and ignores the layers it replaced", () => {
    setup();

    const release = holdDimmedWindowControls();
    resetDimmedWindowControls();
    expect(setWindowControlsDimmed).toHaveBeenLastCalledWith(false);

    release();
    expect(setWindowControlsDimmed).toHaveBeenCalledTimes(2);
  });

  it("does nothing outside the desktop app", () => {
    vi.stubGlobal("window", {});

    const release = holdDimmedWindowControls();
    release();
  });
});
