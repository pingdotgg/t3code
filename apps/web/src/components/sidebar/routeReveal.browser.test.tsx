import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  observeSidebarDraftPromotion,
  type SidebarRouteReveal,
  useActiveRowReveal,
} from "./routeReveal";

const ROW_HEIGHT_PX = 24;

function RevealList(props: {
  readonly reveal: SidebarRouteReveal;
  readonly rowKeys: ReadonlyArray<string>;
  readonly activeKey: string | null;
  readonly inPlace?: boolean;
}) {
  const revealActiveRow = useActiveRowReveal(props.reveal, props.activeKey, props.inPlace);
  return (
    <ul aria-label="Threads" style={{ height: ROW_HEIGHT_PX * 4, overflowY: "auto", margin: 0 }}>
      {props.rowKeys.map((key) => (
        <li
          key={key}
          ref={key === props.activeKey ? (row) => revealActiveRow(row, key) : undefined}
          tabIndex={-1}
          style={{ height: ROW_HEIGHT_PX }}
        >
          {key}
        </li>
      ))}
    </ul>
  );
}

const rowKeys = (count: number) => Array.from({ length: count }, (_, index) => `thread-${index}`);
const newReveal = (): SidebarRouteReveal => ({ observedKey: null, pendingKey: null });

describe("useActiveRowReveal", () => {
  it("scrolls an off-screen row into view when the route opens its thread", async () => {
    const reveal = newReveal();
    const keys = rowKeys(50);
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
      // No router: the route arrives as the activeKey prop.
      { router: false },
    );
    const target = screen.getByText("thread-40", { exact: true });
    await expect.element(target).not.toBeInViewport();

    await screen.rerender(<RevealList reveal={reveal} rowKeys={keys} activeKey="thread-40" />);

    await expect.element(target).toBeInViewport();
  });

  it("leaves the list where it is when the user clicked the row that opened the thread", async () => {
    const reveal = newReveal();
    const keys = rowKeys(50);
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
      // No router: the route arrives as the activeKey prop.
      { router: false },
    );
    await userEvent.hover(screen.getByText("thread-2", { exact: true }));
    // Even a no-op scroll forces a layout of the thread being opened.
    using scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");

    await screen.rerender(<RevealList reveal={reveal} rowKeys={keys} activeKey="thread-2" />);

    await vi.waitFor(() => expect(reveal.pendingKey).toBeNull());
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("leaves the list where it is when a draft open since the mount lists its thread", async () => {
    const reveal = newReveal();
    // The sidebar mounted on the draft, so no row has spent the mount reveal yet.
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={rowKeys(40)} activeKey={null} />,
      // No router: the route arrives as the activeKey prop.
      { router: false },
    );
    observeSidebarDraftPromotion(reveal, "thread-45");

    await screen.rerender(
      <RevealList reveal={reveal} rowKeys={rowKeys(50)} activeKey="thread-45" />,
    );

    await expect.element(screen.getByText("thread-45", { exact: true })).not.toBeInViewport();
  });

  it("reveals the active row when it mounts after the shells arrive", async () => {
    const reveal = newReveal();
    // The route already names the thread, but its environment's shells have not
    // listed it yet.
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={rowKeys(5)} activeKey="thread-40" />,
      // No router: the route arrives as the activeKey prop.
      { router: false },
    );
    await expect.element(screen.getByText("thread-4", { exact: true })).toBeInTheDocument();

    await screen.rerender(
      <RevealList reveal={reveal} rowKeys={rowKeys(50)} activeKey="thread-40" />,
    );

    await expect.element(screen.getByText("thread-40", { exact: true })).toBeInViewport();
  });

  it("reveals a distant row nested inside a content-visibility:auto item, including after a hidden sheet opens", async () => {
    function SkippedContentList(props: {
      readonly reveal: SidebarRouteReveal;
      readonly rowKeys: ReadonlyArray<string>;
      readonly activeKey: string | null;
      readonly initiallyHidden?: boolean;
    }) {
      const revealActiveRow = useActiveRowReveal(props.reveal, props.activeKey);
      return (
        <div
          data-testid="sheet-wrapper"
          style={props.initiallyHidden ? { display: "none" } : undefined}
        >
          <ul
            aria-label="Threads"
            style={{ height: ROW_HEIGHT_PX * 4, overflowY: "auto", margin: 0, padding: 0 }}
          >
            {props.rowKeys.map((key) => (
              <li
                key={key}
                data-thread-item={key}
                style={{
                  listStyle: "none",
                  contentVisibility: "auto",
                  containIntrinsicSize: `auto ${ROW_HEIGHT_PX}px`,
                }}
              >
                <div
                  ref={key === props.activeKey ? (row) => revealActiveRow(row, key) : undefined}
                  style={{ height: ROW_HEIGHT_PX }}
                >
                  {key}
                </div>
              </li>
            ))}
          </ul>
        </div>
      );
    }

    const errors: string[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.message);
    window.addEventListener("error", onError);
    try {
      const keys = rowKeys(200);
      const reveal = newReveal();
      {
        await using screen = await render(
          <SkippedContentList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
          { router: false },
        );

        await screen.rerender(
          <SkippedContentList reveal={reveal} rowKeys={keys} activeKey="thread-180" />,
        );
        await expect.element(screen.getByText("thread-180", { exact: true })).toBeInViewport();
        expect(reveal.pendingKey).toBeNull();
      }

      // Mount a fresh list at scrollTop=0 so the distant row stays skipped by content-visibility:auto
      // when the kept-mounted narrow sheet opens without re-rendering rows.
      const sheetReveal = newReveal();
      using getClientRects = vi.spyOn(Element.prototype, "getClientRects");
      await using sheetScreen = await render(
        <SkippedContentList
          reveal={sheetReveal}
          rowKeys={keys}
          activeKey="thread-190"
          initiallyHidden
        />,
        { router: false },
      );
      await vi.waitFor(() => expect(getClientRects).toHaveBeenCalled());
      expect(sheetReveal.pendingKey).toBe("thread-190");

      const wrapper = sheetScreen.getByTestId("sheet-wrapper").element() as HTMLElement;
      wrapper.style.display = "";
      await expect.element(sheetScreen.getByText("thread-190", { exact: true })).toBeInViewport();
      expect(sheetReveal.pendingKey).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", onError);
    }
  });
});
