import type { ClockStore } from "@t3tools/client-runtime/clock";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { visibleClock } from "./visibleClock";

function fakeWindow(visibilityState: DocumentVisibilityState) {
  const document = Object.assign(new EventTarget(), { visibilityState });
  const setVisibility = (next: DocumentVisibilityState) => {
    document.visibilityState = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const view = Object.assign(new EventTarget(), { document }) as unknown as Window;
  return { view, setVisibility };
}

/** The desktop app's main window, with fresh modules that listen to its bridge. */
async function desktopWindow(visibilityState: DocumentVisibilityState) {
  const { view, setVisibility } = fakeWindow(visibilityState);
  let setHidden: (hidden: boolean) => void = () => {};
  Object.assign(view, {
    desktopBridge: {
      onWindowHiddenStateChange: (listener: (hidden: boolean) => void) => {
        setHidden = listener;
        return () => {};
      },
    },
  });
  vi.stubGlobal("window", view);
  vi.resetModules();
  const [clock, activity] = await Promise.all([
    import("./visibleClock"),
    import("./documentActivity"),
  ]);
  return { view, setVisibility, setHidden, ...clock, ...activity };
}

function fakeClock() {
  const listeners = new Set<() => void>();
  const clock: ClockStore<number> = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => 0,
  };
  return { clock, listeners };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("visibleClock", () => {
  it("drops the clock while the window is hidden and notifies on return", () => {
    const { view, setVisibility } = fakeWindow("visible");
    const { clock, listeners } = fakeClock();
    const listener = vi.fn();

    const unsubscribe = visibleClock(clock, view).subscribe(listener);
    expect(listeners.size).toBe(1);

    setVisibility("hidden");
    expect(listeners.size).toBe(0);

    setVisibility("visible");
    expect(listeners.size).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it("does not start the clock in a hidden window", () => {
    const { view } = fakeWindow("hidden");
    const { clock, listeners } = fakeClock();

    visibleClock(clock, view).subscribe(() => {});
    expect(listeners.size).toBe(0);
  });

  it("drops the main window's clock when desktop reports it hidden", async () => {
    const { view, setHidden, visibleClock: freshVisibleClock } = await desktopWindow("visible");
    const { clock, listeners } = fakeClock();
    freshVisibleClock(clock, view).subscribe(() => {});
    expect(listeners.size).toBe(1);

    setHidden(true);
    expect(listeners.size).toBe(0);

    setHidden(false);
    expect(listeners.size).toBe(1);
  });

  it("counts no return while desktop keeps a hidden window's page running", async () => {
    const { view, setHidden, setVisibility, subscribePageReturn } = await desktopWindow("hidden");
    const onReturn = vi.fn();
    subscribePageReturn(onReturn);

    setHidden(true);
    setVisibility("visible");
    setVisibility("hidden");
    expect(onReturn).not.toHaveBeenCalled();

    setVisibility("visible");
    expect(onReturn).toHaveBeenCalledTimes(1);

    // A pop-out kept the page in use all along, so its main window coming back is no return.
    setHidden(true);
    setHidden(false);
    expect(onReturn).toHaveBeenCalledTimes(1);

    // The user comes back while a capture still runs.
    setVisibility("hidden");
    setHidden(true);
    setVisibility("visible");
    view.dispatchEvent(new Event("focus"));
    expect(onReturn).toHaveBeenCalledTimes(2);
  });
});
