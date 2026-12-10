import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { attachTimelineViewport } from "./timelineViewport";

describe("attachTimelineViewport", () => {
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

  it("hears bare-page scroll keys in a thread pop-out but not in an embedded side chat", async () => {
    await using screen = await render(
      <>
        <div data-side-chat-pane>
          <div data-testid="side-timeline" style={{ height: 300, overflowY: "auto" }}>
            <div style={{ height: 900 }} />
          </div>
        </div>
        <iframe title="Pop-out" sandbox="allow-same-origin" />
      </>,
      { router: false },
    );
    const sideTimeline = screen.getByTestId("side-timeline").element() as HTMLElement;
    const frame = screen.getByTitle("Pop-out").element() as HTMLIFrameElement;
    // A pop-out draws its chat into its own window's body, wrapped in a side chat pane.
    const popoutDoc = frame.contentDocument!;
    const popoutPane = document.createElement("div");
    popoutPane.setAttribute("data-side-chat-pane", "");
    const popoutTimeline = document.createElement("div");
    popoutPane.append(popoutTimeline);
    popoutDoc.body.append(popoutPane);
    const navigations: unknown[] = [];
    const sideViewport = attachTimelineViewport(sideTimeline);
    sideViewport.subscribe((navigation) => navigations.push({ side: navigation }));
    const popoutViewport = attachTimelineViewport(popoutTimeline);
    popoutViewport.subscribe((navigation) => navigations.push({ popout: navigation }));

    await userEvent.keyboard("{PageUp}");
    frame.contentWindow!.focus();
    await userEvent.keyboard("{PageUp}");

    expect(navigations).toEqual([{ popout: { source: "key", key: "PageUp", direction: "up" } }]);
    sideViewport.dispose();
    popoutViewport.dispose();
  });
});
