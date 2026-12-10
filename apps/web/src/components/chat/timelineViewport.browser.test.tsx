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
});
