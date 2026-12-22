import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { attachTimelineViewport, navigationReleasesFollow } from "./timelineViewport";

describe("attachTimelineViewport", () => {
  it("reports an upward scroll only while input is on an embedded frame", async () => {
    // A plain scroller; the viewport needs no routes.
    await using screen = await render(
      <div>
        <div data-testid="outside" style={{ height: 40 }} />
        <div data-testid="timeline" style={{ height: 300, overflowY: "auto" }}>
          <div style={{ height: 1200 }} />
          <iframe
            title="render"
            sandbox=""
            srcDoc="<p>frame</p>"
            style={{ display: "block", height: 200 }}
          />
          <div data-testid="tail" style={{ height: 1200 }} />
        </div>
      </div>,
      { router: false },
    );
    const timeline = screen.getByTestId("timeline").element() as HTMLElement;
    const tail = screen.getByTestId("tail").element() as HTMLElement;
    const scrolled = () =>
      new Promise<void>((resolve) =>
        timeline.addEventListener("scroll", () => resolve(), { once: true }),
      );
    let scroll = scrolled();
    timeline.scrollTop = 1500;
    await scroll;
    const viewport = attachTimelineViewport(timeline);
    const sources: string[] = [];
    viewport.subscribe((navigation) => sources.push(navigation.source));

    await userEvent.hover(screen.getByTestId("outside"));
    scroll = scrolled();
    timeline.scrollTop -= 100;
    await scroll;
    // Content that shrinks and grows back in one task clamps scrollTop with no input at all.
    scroll = scrolled();
    timeline.scrollTop = timeline.scrollHeight;
    await scroll;
    scroll = scrolled();
    tail.style.height = "400px";
    void timeline.scrollTop;
    tail.style.height = "1200px";
    await scroll;
    expect(sources).toEqual([]);

    await userEvent.hover(screen.getByTitle("render"));
    scroll = scrolled();
    timeline.scrollTop -= 100;
    await scroll;
    expect(sources).toEqual(["scroll"]);
    const frame = screen.getByTitle("render").element() as HTMLIFrameElement;
    const resize = (height: number, source: Window | null = frame.contentWindow) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          source,
          data: { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } },
        }),
      );
    sources.length = 0;
    resize(200);
    resize(400);
    expect(sources).toEqual([]);
    frame.focus();
    resize(400, window);
    resize(400);
    expect(sources).toEqual([]);
    resize(600);
    resize(200);
    expect(sources).toEqual(["command", "command"]);
    viewport.dispose();
    resize(800);
    expect(sources).toEqual(["command", "command"]);
  });

  it("hears upward wheel and keyboard navigation in a popped-out panel's DOM", () => {
    const popout = window.open("about:blank", "", "popup,width=400,height=300");
    if (!popout) throw new Error("could not open test pop-out");
    using _popout = { [Symbol.dispose]: () => popout.close() };
    const view = popout as typeof window;
    const timeline = view.document.createElement("div");
    const message = view.document.createElement("p");
    view.document.body.append(timeline);
    timeline.append(message);
    expect(message).not.toBeInstanceOf(Element);
    const viewport = attachTimelineViewport(timeline);
    using _viewport = { [Symbol.dispose]: viewport.dispose };
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));
    message.dispatchEvent(new view.WheelEvent("wheel", { bubbles: true, deltaY: -80 }));
    message.dispatchEvent(new view.KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }));
    view.document.body.dispatchEvent(
      new view.KeyboardEvent("keydown", { bubbles: true, key: "Home" }),
    );
    expect(navigations).toEqual([
      { source: "wheel", direction: "up" },
      { source: "key", key: "PageUp", direction: "up" },
      { source: "key", key: "Home", direction: "up" },
    ]);
  });

  it("reports a scrollbar press but not a click on the scroller's empty padding", async () => {
    await using screen = await render(
      <div
        data-testid="timeline"
        style={{ height: 300, width: 400, overflowY: "auto", padding: "0 42px" }}
      >
        <div style={{ height: 1200 }} />
      </div>,
      { router: false },
    );
    const timeline = screen.getByTestId("timeline").element() as HTMLElement;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));

    await userEvent.click(screen.getByTestId("timeline"), { position: { x: 10, y: 150 } });
    await userEvent.click(screen.getByTestId("timeline"), {
      position: { x: timeline.offsetWidth - 2, y: 150 },
    });

    expect(navigations).toEqual([
      { source: "pointer", onScrollbar: false },
      { source: "pointer", onScrollbar: true },
    ]);
    viewport.dispose();
  });

  it("keeps following until middle-button autoscroll moves the timeline up", async () => {
    await using screen = await render(
      <div data-testid="timeline" style={{ height: 300, width: 400, overflowY: "auto" }}>
        <div style={{ height: 1200 }} />
      </div>,
      { router: false },
    );
    const target = screen.getByTestId("timeline");
    const timeline = target.element() as HTMLElement;
    timeline.scrollTop = timeline.scrollHeight;
    const viewport = attachTimelineViewport(timeline);
    using _viewport = { [Symbol.dispose]: viewport.dispose };
    const releases: boolean[] = [];
    viewport.subscribe((navigation) =>
      releases.push(
        navigationReleasesFollow(navigation, {
          contentScrollsUp: () => timeline.scrollTop > 0,
          awayFromEnd: () => false,
        }),
      ),
    );
    // Native middle-button autoscroll is platform-dependent. Replay its input
    // sequence, including the release before scrolling in click-to-scroll mode.
    timeline.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 1 }),
    );
    timeline.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 1 }),
    );
    expect(releases).toEqual([false]);
    const scrolled = new Promise((resolve) =>
      timeline.addEventListener("scroll", resolve, { once: true }),
    );
    timeline.scrollTop -= timeline.clientHeight;
    await scrolled;
    expect(releases).toEqual([false, true]);
  });

  it("reports Shift+Space, Ctrl+Home, and Ctrl+End as key navigation without firing on space-activated controls", async () => {
    await using screen = await render(
      <div data-testid="timeline" style={{ height: 300, width: 400, overflowY: "auto" }}>
        <div style={{ height: 900 }} />
        <a href="https://example.com" data-testid="link">
          Example
        </a>
        <button type="button" data-testid="button">
          Action
        </button>
      </div>,
      { router: false },
    );
    const timeline = screen.getByTestId("timeline").element() as HTMLElement;
    const link = screen.getByTestId("link").element() as HTMLAnchorElement;
    const button = screen.getByTestId("button").element() as HTMLButtonElement;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));

    timeline.scrollTop = timeline.scrollHeight;
    link.focus();
    await userEvent.keyboard("{Shift>} {/Shift}");
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{Shift>}{ArrowUp}{/Shift}");
    await userEvent.keyboard("{Control>}{Shift>} {/Shift}{/Control}");
    await userEvent.keyboard("{Control>}{ArrowUp}{/Control}");
    await userEvent.keyboard("{Control>}{Home}{/Control}");
    await userEvent.keyboard("{Control>}{End}{/Control}");

    button.focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{Shift>} {/Shift}");

    expect(navigations).toEqual([
      { source: "key", key: " ", direction: "up" },
      { source: "key", key: " ", direction: "down" },
      { source: "key", key: "Home", direction: "up" },
      { source: "key", key: "End", direction: "down" },
    ]);
    viewport.dispose();
  });

  it("leaves scroll keys typed into a popped-out panel's field and button alone", () => {
    const popout = window.open("about:blank", "", "popup,width=640,height=480");
    if (popout === null) throw new Error("expected pop-out window to open");
    using _popout = { [Symbol.dispose]: () => popout.close() };
    const timeline = popout.document.createElement("div");
    timeline.style.cssText = "height: 300px; overflow-y: auto";
    timeline.innerHTML = '<div style="height: 900px"></div><input><button>Action</button>';
    popout.document.body.append(timeline);
    timeline.scrollTop = timeline.scrollHeight;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));
    const press = (target: Element, key: string, shiftKey = false) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, shiftKey }));

    press(timeline.querySelector("input")!, "Home");
    press(timeline.querySelector("input")!, "ArrowUp");
    press(timeline.querySelector("button")!, " ", true);
    expect(navigations).toEqual([]);

    press(timeline, "ArrowUp");
    expect(navigations).toEqual([{ source: "key", key: "ArrowUp", direction: "up" }]);
    viewport.dispose();
  });
});
