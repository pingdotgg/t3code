import { describe, expect, it } from "vite-plus/test";

import { installIosKeyboardViewport } from "./iosKeyboardViewport";

describe("iOS WebKit visualViewport shell", () => {
  const IPHONE_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
  const ANDROID_UA =
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";

  function iosFixture(userAgent = IPHONE_UA) {
    const attrs = (tagName = "DIV", isContentEditable = false) => {
      const a = new Map<string, string>();
      const s = new Map<string, string>();
      return {
        tagName,
        isContentEditable,
        isConnected: true,
        style: {
          get height() {
            return s.get("height") ?? "";
          },
          set height(v: string) {
            s.set("height", v);
          },
          get transform() {
            return s.get("transform") ?? "";
          },
          set transform(v: string) {
            s.set("transform", v);
          },
          setProperty: (k: string, v: string) => s.set(k, v),
          removeProperty: (k: string) => s.delete(k),
        },
        setAttribute: (k: string, v: string) => a.set(k, v),
        removeAttribute: (k: string) => a.delete(k),
        hasAttribute: (k: string) => a.has(k),
      };
    };
    const html = attrs("HTML");
    const root = attrs("DIV");
    const editor = attrs("DIV", true);
    const viewport = Object.assign(new EventTarget(), {
      width: 390,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    const doc = Object.assign(new EventTarget(), {
      documentElement: html,
      activeElement: null as ReturnType<typeof attrs> | null,
      visibilityState: "visible",
      getElementById: (id: string) => (id === "root" ? root : null),
      querySelector: () => null,
    });
    const win = Object.assign(new EventTarget(), {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 3,
      scrollX: 0,
      scrollY: 0,
      visualViewport: viewport,
      navigator: { userAgent, maxTouchPoints: 5 },
      document: doc,
      scrollTo: (x: number, y: number) => {
        win.scrollX = x;
        win.scrollY = y;
      },
    });
    const stop = installIosKeyboardViewport(win as unknown as Window);
    return { html, root, editor, viewport, doc, win, stop };
  }

  it("locks shell height and offset for Safari fixed innerHeight and Brave shrinking innerHeight", () => {
    const { html, root, editor, viewport, doc, win, stop } = iosFixture();
    expect(html.hasAttribute("data-ios-viewport")).toBe(true);

    doc.activeElement = editor;
    doc.dispatchEvent(new Event("focusin"));
    Object.assign(viewport, { height: 460, offsetTop: 120 });
    viewport.dispatchEvent(new Event("resize"));
    expect(html.hasAttribute("data-ios-keyboard")).toBe(true);
    expect(root.style.height).toBe("460px");
    expect(root.style.transform).toBe("translate3d(0, 120px, 0)");

    // Brave iOS shrinks window.innerHeight alongside visualViewport.height.
    win.innerHeight = 405;
    Object.assign(viewport, { height: 405, offsetTop: 0 });
    viewport.dispatchEvent(new Event("resize"));
    expect(html.hasAttribute("data-ios-keyboard")).toBe(true);
    expect(root.style.height).toBe("405px");

    doc.activeElement = null;
    doc.dispatchEvent(new Event("focusout"));
    win.innerHeight = 844;
    Object.assign(viewport, { height: 844, offsetTop: 0 });
    viewport.dispatchEvent(new Event("resize"));
    expect(html.hasAttribute("data-ios-keyboard")).toBe(false);
    expect(root.style.height).toBe("844px");
    stop();
  });

  it("steps aside during pinch zoom and skips non-iOS browsers", () => {
    const ios = iosFixture();
    Object.assign(ios.viewport, { scale: 1.8 });
    ios.viewport.dispatchEvent(new Event("resize"));
    expect(ios.html.hasAttribute("data-ios-viewport")).toBe(false);
    Object.assign(ios.viewport, { scale: 1 });
    ios.viewport.dispatchEvent(new Event("resize"));
    expect(ios.html.hasAttribute("data-ios-viewport")).toBe(true);
    ios.stop();

    const android = iosFixture(ANDROID_UA);
    expect(android.html.hasAttribute("data-ios-viewport")).toBe(false);
    android.stop();
  });
});
