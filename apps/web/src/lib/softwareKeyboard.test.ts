import { describe, expect, it, vi } from "vite-plus/test";

import { createSoftwareKeyboardStore } from "./softwareKeyboard";

function at(event: Event, timeStamp: number, target?: Element) {
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  if (target) Object.defineProperty(event, "target", { value: target });
  return event;
}

function fixture(
  options: { native?: boolean; overlay?: boolean; desktop?: boolean; coarsePointer?: boolean } = {},
) {
  const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, scale: 1 });
  const keyboard = Object.assign(new EventTarget(), {
    boundingRect: { height: 0 },
    overlaysContent: options.overlay ?? false,
  });
  const win = Object.assign(new EventTarget(), {
    innerHeight: 844,
    innerWidth: 390,
    visualViewport: viewport,
    matchMedia: (query: string) => ({
      matches: query === "(pointer: coarse)" && (options.coarsePointer ?? true),
    }),
    navigator: options.native ? { virtualKeyboard: keyboard } : {},
  });
  const store = createSoftwareKeyboardStore(win as unknown as Window, options.desktop ?? false);
  const resize = (height: number, width = viewport.width, scale = viewport.scale, time = 0) => {
    Object.assign(viewport, { height, width, scale });
    viewport.dispatchEvent(at(new Event("resize"), time));
  };
  // `interactive-widget=resizes-content`: Android resizes the layout viewport too.
  const resizeLayout = (height: number, width = win.innerWidth, time = 0) => {
    Object.assign(win, { innerHeight: height, innerWidth: width });
    resize(height, width, viewport.scale, time);
  };
  const gesture = (type: "pointerup" | "focusin", time: number, editable = true) => {
    const target = { closest: () => (editable ? target : null) };
    win.dispatchEvent(at(new Event(type), time, target as unknown as Element));
  };
  const geometry = (height: number) => {
    keyboard.boundingRect.height = height;
    keyboard.dispatchEvent(new Event("geometrychange"));
  };
  return { store, viewport, keyboard, win, resize, resizeLayout, gesture, geometry };
}

describe("software keyboard detection", () => {
  it("follows native keyboard geometry even when the viewport does not resize", () => {
    const { store, geometry } = fixture({ native: true, overlay: true });
    const observed: boolean[] = [];
    const unsubscribe = store.subscribe(() => observed.push(store.getSnapshot()));
    expect(store.getSnapshot()).toBe(false);

    geometry(300);
    expect(store.getSnapshot()).toBe(true);
    geometry(0);
    expect(store.getSnapshot()).toBe(false);
    expect(observed).toEqual([true, false]);

    unsubscribe();
    geometry(300);
    expect(observed).toEqual([true, false]);
  });

  // regression: #21763 composer Enter sent instead of inserting a newline on software keyboards
  it("prefers overlay geometry over a misleading viewport height", () => {
    const { store, resize, geometry } = fixture({ native: true, overlay: true });
    const unsubscribe = store.subscribe(() => {});
    resize(500);
    expect(store.getSnapshot()).toBe(false);
    geometry(300);
    expect(store.getSnapshot()).toBe(true);
    geometry(0);
    expect(store.getSnapshot()).toBe(false);
    unsubscribe();
  });

  it.each([false, true])("falls back to viewport changes with native API present: %s", (native) => {
    const { store, resize, keyboard } = fixture({ native });
    const unsubscribe = store.subscribe(() => {});

    resize(500);
    expect(store.getSnapshot()).toBe(true);
    resize(550);
    expect(store.getSnapshot()).toBe(true);
    resize(844);
    expect(store.getSnapshot()).toBe(false);
    expect(keyboard.overlaysContent).toBe(false);
    unsubscribe();
  });

  // regression: #21763 composer Enter sent instead of inserting a newline on software keyboards
  it("detects a docked keyboard when subscribing after it has opened", () => {
    const { store, resize } = fixture();
    resize(500);
    const unsubscribe = store.subscribe(() => {});
    expect(store.getSnapshot()).toBe(true);
    resize(844);
    expect(store.getSnapshot()).toBe(false);
    unsubscribe();
  });

  it("follows a keyboard that resizes the layout viewport with the visual one", () => {
    const { store, resizeLayout, gesture } = fixture();
    const unsubscribe = store.subscribe(() => {});
    gesture("focusin", 1000);
    resizeLayout(540, 390, 1300);
    resizeLayout(540, 390, 1350);
    expect(store.getSnapshot()).toBe(true);
    resizeLayout(600, 390, 9000);
    expect(store.getSnapshot()).toBe(true);
    resizeLayout(844, 390, 10000);
    expect(store.getSnapshot()).toBe(false);
    gesture("pointerup", 20000);
    resizeLayout(540, 390, 20300);
    expect(store.getSnapshot()).toBe(true);
    resizeLayout(390, 540, 30000);
    expect(store.getSnapshot()).toBe(false);
    unsubscribe();
  });

  it.each([
    ["on a touchscreen laptop, where the mouse is the primary pointer", false, true, 1000],
    ["after a tap outside an editable element", true, false, 1000],
    ["on a tablet with a hardware keyboard, long after the composer took focus", true, true, -9000],
  ])(
    "treats a shorter layout viewport as a window resize %s",
    (_, coarsePointer, editable, time) => {
      const { store, resizeLayout, gesture } = fixture({ coarsePointer });
      const unsubscribe = store.subscribe(() => {});
      gesture("pointerup", time, editable);
      resizeLayout(600, 390, 1250);
      resizeLayout(600, 390, 1300);
      expect(store.getSnapshot()).toBe(false);
      unsubscribe();
    },
  );

  it("ignores small height changes such as the browser toolbar", () => {
    const { store, resize } = fixture();
    const unsubscribe = store.subscribe(() => {});
    resize(750);
    expect(store.getSnapshot()).toBe(false);
    resize(700);
    expect(store.getSnapshot()).toBe(false);
    unsubscribe();
  });

  it("ignores pinch zoom and recognizes keyboard changes at the new scale", () => {
    const { store, resize } = fixture();
    const unsubscribe = store.subscribe(() => {});
    resize(422, 195, 2);
    expect(store.getSnapshot()).toBe(false);
    resize(300);
    expect(store.getSnapshot()).toBe(true);
    resize(422);
    expect(store.getSnapshot()).toBe(false);
    unsubscribe();
  });

  it("does not mistake rotation for an open keyboard", () => {
    const { store, resizeLayout } = fixture();
    const unsubscribe = store.subscribe(() => {});
    resizeLayout(390, 844);
    expect(store.getSnapshot()).toBe(false);
    unsubscribe();
  });

  it("recognizes keyboard closure despite viewport rounding at high zoom", () => {
    const { store, resize } = fixture();
    resize(211, 98, 4);
    const unsubscribe = store.subscribe(() => {});
    resize(150);
    expect(store.getSnapshot()).toBe(true);
    resize(210.6);
    expect(store.getSnapshot()).toBe(false);
    unsubscribe();
  });

  it("bypasses both native geometry and viewport detection on desktop", () => {
    const { store, geometry, resize } = fixture({ native: true, overlay: true, desktop: true });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    geometry(300);
    resize(500);
    expect(store.getSnapshot()).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});
