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
  const [clock, activity, popoutStore] = await Promise.all([
    import("./visibleClock"),
    import("./documentActivity"),
    import("../threadPopoutStore"),
  ]);
  return { view, setVisibility, setHidden, ...clock, ...activity, ...popoutStore };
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

  it("fires page return, document return, and window focus for open thread pop-outs without leaking or double-firing", async () => {
    const {
      view: mainView,
      setHidden,
      setVisibility: setMainVisibility,
      subscribePageReturn,
      subscribeWindowFocus,
      subscribeDocumentReturn,
      useThreadPopoutStore,
    } = await desktopWindow("hidden");

    const first = fakeWindow("visible");
    const second = fakeWindow("visible");
    const firstPopout = { key: "local:thread-1", window: first.view };
    const secondPopout = { key: "local:thread-2", window: second.view };
    const stubPopout = { key: "local:stub", window: {} };

    const addWindowSpy = vi.spyOn(first.view, "addEventListener");
    const removeWindowSpy = vi.spyOn(first.view, "removeEventListener");
    const addDocSpy = vi.spyOn(first.view.document, "addEventListener");
    const removeDocSpy = vi.spyOn(first.view.document, "removeEventListener");

    // Pre-open first pop-out and a stubbed entry before subscribing.
    useThreadPopoutStore.setState({ popouts: [firstPopout, stubPopout] as never });

    const onPageReturn = vi.fn();
    const onDocumentReturn = vi.fn();
    const onWindowFocus = vi.fn();
    const stopPage = subscribePageReturn(onPageReturn);
    const stopDoc = subscribeDocumentReturn(onDocumentReturn);
    const stopFocus = subscribeWindowFocus(onWindowFocus);

    expect(addWindowSpy).toHaveBeenCalledTimes(1);
    expect(addDocSpy).toHaveBeenCalledTimes(1);

    // Alt-tab into an already-visible pop-out fires focus/document return once, not page return.
    first.view.dispatchEvent(new Event("focus"));
    expect(onDocumentReturn).toHaveBeenCalledTimes(1);
    expect(onWindowFocus).toHaveBeenCalledTimes(1);
    expect(onWindowFocus).toHaveBeenLastCalledWith(first.view);
    expect(onPageReturn).toHaveBeenCalledTimes(0);

    // Unrelated store updates and opening a second pop-out do not re-attach or double-fire.
    useThreadPopoutStore.setState({ workingKey: firstPopout.key });
    useThreadPopoutStore.setState({ popouts: [firstPopout, secondPopout] as never });
    expect(addWindowSpy).toHaveBeenCalledTimes(1);
    expect(addDocSpy).toHaveBeenCalledTimes(1);

    first.view.dispatchEvent(new Event("focus"));
    expect(onDocumentReturn).toHaveBeenCalledTimes(2);
    expect(onWindowFocus).toHaveBeenCalledTimes(2);

    // Cycling a second pop-out while another pop-out stays visible is not an app page return.
    second.setVisibility("hidden");
    second.setVisibility("visible");
    expect(onPageReturn).toHaveBeenCalledTimes(0);
    expect(onDocumentReturn).toHaveBeenCalledTimes(2);
    expect(onWindowFocus).toHaveBeenCalledTimes(2);

    // Focusing the restored pop-out still fires window focus and document return.
    second.view.dispatchEvent(new Event("focus"));
    expect(onPageReturn).toHaveBeenCalledTimes(0);
    expect(onDocumentReturn).toHaveBeenCalledTimes(3);
    expect(onWindowFocus).toHaveBeenCalledTimes(3);
    expect(onWindowFocus).toHaveBeenLastCalledWith(second.view);

    // Only when every window is out of view does restoring a pop-out fire page return.
    first.setVisibility("hidden");
    second.setVisibility("hidden");
    expect(onPageReturn).toHaveBeenCalledTimes(0);

    second.setVisibility("visible");
    expect(onPageReturn).toHaveBeenCalledTimes(1);
    expect(onDocumentReturn).toHaveBeenCalledTimes(4);
    expect(onWindowFocus).toHaveBeenCalledTimes(3);

    // Restoring another pop-out or the main window while one pop-out is already visible does not re-fire page return.
    first.setVisibility("visible");
    setMainVisibility("visible");
    expect(onPageReturn).toHaveBeenCalledTimes(1);

    // While the main window stays visible, cycling a pop-out hidden -> visible does not fire page return.
    second.setVisibility("hidden");
    second.setVisibility("visible");
    expect(onPageReturn).toHaveBeenCalledTimes(1);

    // With desktop keeping the main page unthrottled while hidden, hiding all pop-outs and restoring main fires page return once.
    setHidden(true);
    first.setVisibility("hidden");
    second.setVisibility("hidden");
    expect(onPageReturn).toHaveBeenCalledTimes(1);

    mainView.dispatchEvent(new Event("focus"));
    expect(onPageReturn).toHaveBeenCalledTimes(2);
    expect(onWindowFocus).toHaveBeenCalledTimes(4);
    expect(onWindowFocus).toHaveBeenLastCalledWith(mainView);

    // Removing a pop-out tears down its listeners immediately.
    useThreadPopoutStore.setState({ popouts: [secondPopout] as never });
    expect(removeWindowSpy).toHaveBeenCalledTimes(1);
    expect(removeDocSpy).toHaveBeenCalledTimes(1);
    first.view.dispatchEvent(new Event("focus"));
    first.setVisibility("hidden");
    first.setVisibility("visible");
    expect(onPageReturn).toHaveBeenCalledTimes(2);
    expect(onWindowFocus).toHaveBeenCalledTimes(4);

    // Closing the last visible pop-out while main is desktop-hidden leaves no window in view, so restoring main returns once.
    second.setVisibility("visible");
    setHidden(true);
    useThreadPopoutStore.setState({ popouts: [] as never });
    setHidden(false);
    expect(onPageReturn).toHaveBeenCalledTimes(3);

    // Unsubscribing cleans up all remaining listeners and is idempotent.
    stopPage();
    stopDoc();
    stopFocus();
    stopPage();
    stopDoc();
    stopFocus();

    const pageCallsAfterUnsub = onPageReturn.mock.calls.length;
    const docCallsAfterUnsub = onDocumentReturn.mock.calls.length;
    const focusCallsAfterUnsub = onWindowFocus.mock.calls.length;
    second.view.dispatchEvent(new Event("focus"));
    second.setVisibility("hidden");
    second.setVisibility("visible");
    mainView.dispatchEvent(new Event("focus"));
    expect(onPageReturn).toHaveBeenCalledTimes(pageCallsAfterUnsub);
    expect(onDocumentReturn).toHaveBeenCalledTimes(docCallsAfterUnsub);
    expect(onWindowFocus).toHaveBeenCalledTimes(focusCallsAfterUnsub);
  });
});
