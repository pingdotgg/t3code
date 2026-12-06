import "~/index.css";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { InlineButton } from "../ui/button";
import { ThreadNow, type ThreadNowItem } from "./ThreadNow";

const QUESTION =
  "Keep the old notes table and migrate it lazily, or drop it now and backfill from the event log?";

const item = (overrides: Partial<ThreadNowItem> = {}): ThreadNowItem => ({
  id: "line",
  icon: <span />,
  title: QUESTION,
  actions: [
    <InlineButton key="keep">Keep it</InlineButton>,
    <InlineButton key="drop">Drop it</InlineButton>,
  ],
  ...overrides,
});

const view = (props: Partial<Parameters<typeof ThreadNow>[0]>) => (
  <ThreadNow attention={null} work={null} syncPhase={null} goal={null} {...props} />
);

const lines = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-thread-now-line]"),
];

describe("ThreadNow pair line", () => {
  it("wraps a long question at a narrow width and keeps its options inside the line", async () => {
    await using screen = await render(<div style={{ width: 280 }}>{view({ pair: item() })}</div>);

    const [line] = lines(screen.container);
    const title = [...line!.children].find((child) => child.textContent === QUESTION)!;
    const style = getComputedStyle(title);
    expect(style.whiteSpace).toBe("normal");
    expect(style.textOverflow).not.toBe("ellipsis");
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
    expect(title.getBoundingClientRect().height).toBeGreaterThan(2 * parseFloat(style.lineHeight));

    const lineRight = line!.getBoundingClientRect().right;
    for (const button of line!.querySelectorAll("button")) {
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(lineRight);
    }
  });

  it("still truncates the other lines to one", async () => {
    await using screen = await render(
      <div style={{ width: 280 }}>{view({ work: item(), goal: item() })}</div>,
    );

    for (const line of lines(screen.container)) {
      const title = [...line.children].find((child) => child.textContent === QUESTION)!;
      const style = getComputedStyle(title);
      expect(style.textOverflow).toBe("ellipsis");
      expect(style.whiteSpace).toBe("nowrap");
    }
  });
});

describe("ThreadNow announcements", () => {
  it("announces attention and a pair line that needs the person as alerts", async () => {
    await using screen = await render(
      view({
        attention: item({ id: "attention" }),
        pair: item({ id: "pair", needsPerson: true }),
      }),
    );

    expect(lines(screen.container).map((line) => line.getAttribute("role"))).toEqual([
      "alert",
      "alert",
    ]);
  });

  it("gives a pair line that needs no one a status role, and leaves other lines unannounced", async () => {
    await using screen = await render(
      view({ pair: item({ id: "pair" }), work: item({ id: "work" }), goal: item({ id: "goal" }) }),
    );

    expect(lines(screen.container).map((line) => line.getAttribute("role"))).toEqual([
      "status",
      null,
      null,
    ]);
  });
});
