import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { attachTimelineViewport } from "./timelineViewport";

describe("attachTimelineViewport", () => {
  it("hears upward wheel and keyboard navigation in the thread pop-out's DOM", () => {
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

  it("reports scrollbar and middle-button presses but not a click on the scroller's empty padding", async () => {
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
    await userEvent.click(screen.getByTestId("timeline"), {
      position: { x: 10, y: 150 },
      button: "middle",
    });

    const link = document.createElement("a");
    link.href = "#message";
    timeline.append(link);
    link.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 1, pointerType: "mouse" }),
    );

    expect(navigations).toEqual([
      { source: "pointer", startsScroll: false },
      { source: "pointer", startsScroll: true },
      { source: "pointer", startsScroll: true },
      { source: "pointer", startsScroll: false },
    ]);
    viewport.dispose();
  });

  it("reports Shift+Space as upward key navigation without firing on space-activated controls", async () => {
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

    button.focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{Shift>} {/Shift}");

    expect(navigations).toEqual([
      { source: "key", key: " ", direction: "up" },
      { source: "key", key: " ", direction: "down" },
    ]);
    viewport.dispose();
  });
});
