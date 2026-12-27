import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function fakeWindow() {
  const document = Object.assign(new EventTarget(), {
    visibilityState: "visible" as DocumentVisibilityState,
  });
  const view = Object.assign(new EventTarget(), {
    document,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
  });
  Object.assign(document, { defaultView: view });
  return view as unknown as Window;
}

function fakeElement(view: Window) {
  const style = new Map<string, string>();
  let marked = false;
  const element = {
    ownerDocument: view.document,
    style: { setProperty: (name: string, value: string) => style.set(name, value) },
    toggleAttribute: (_name: string, force: boolean) => (marked = force),
    removeAttribute: () => (marked = false),
  } as unknown as HTMLElement;
  return { element, state: () => style.get("--visible-animation-state"), marked: () => marked };
}

/** The desktop app's main window, with fresh modules that listen to its bridge. */
async function desktopWindow() {
  const view = fakeWindow();
  let setHidden: (hidden: boolean) => void = () => {};
  Object.assign(view, {
    desktopBridge: {
      onWindowHiddenStateChange: (listener: (hidden: boolean) => void) => {
        setHidden = listener;
        return () => {};
      },
    },
  });
  let intersect: (target: Element) => void = () => {};
  class FakeIntersectionObserver {
    constructor(callback: IntersectionObserverCallback) {
      intersect = (target) =>
        callback(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("window", view);
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  vi.resetModules();
  const { observeVisibleAnimation } = await import("./visibleAnimation");
  return {
    view,
    observeVisibleAnimation,
    setHidden: (hidden: boolean) => setHidden(hidden),
    intersect: (element: Element) => intersect(element),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("observeVisibleAnimation", () => {
  it("pauses the main window's animations while desktop reports it hidden", async () => {
    const { view, observeVisibleAnimation, setHidden, intersect } = await desktopWindow();
    const main = fakeElement(view);
    const popout = fakeElement(fakeWindow());
    observeVisibleAnimation(main.element);
    observeVisibleAnimation(popout.element);
    intersect(main.element);
    intersect(popout.element);
    expect(main.state()).toBe("running");
    expect(main.marked()).toBe(true);

    // A thread pop-out keeps the page unthrottled, so its document still reads visible.
    setHidden(true);
    expect(main.state()).toBe("paused");
    expect(main.marked()).toBe(false);
    expect(popout.state()).toBe("running");

    setHidden(false);
    expect(main.state()).toBe("running");
  });

  it("keeps a document's listener while another of its animations is still observed", async () => {
    const { view, observeVisibleAnimation, setHidden, intersect } = await desktopWindow();
    const first = fakeElement(view);
    const second = fakeElement(view);
    const stopFirst = observeVisibleAnimation(first.element);
    observeVisibleAnimation(second.element);
    intersect(second.element);

    stopFirst?.();
    setHidden(true);
    expect(second.state()).toBe("paused");
  });
});
