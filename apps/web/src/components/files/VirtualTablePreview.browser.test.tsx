import { describe, expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { PREVIEW_PAGE_ROWS } from "./largeTextProtocol";
import VirtualTablePreview from "./VirtualTablePreview";

describe("VirtualTablePreview", () => {
  it.each([
    { mode: "text", source: true },
    { mode: "table", source: false },
  ])("fits a seven-digit line number in its gutter ($mode)", async ({ source }) => {
    const count = 1_234_567;
    await using screen = await render(
      <div style={{ width: 900, height: 600, display: "flex" }}>
        <VirtualTablePreview
          name="big.log"
          count={count}
          columns={source ? 1 : 2}
          source={source}
          getRows={(page) =>
            Array.from({ length: PREVIEW_PAGE_ROWS }, (_, row) =>
              source ? [`line ${page * PREVIEW_PAGE_ROWS + row + 1}`] : ["alpha", "beta"],
            )
          }
          revealLine={count}
          revealRequestId={1}
        />
      </div>,
    );
    const selector = `[data-preview-row="${count - 1}"]`;
    await expect.poll(() => screen.container.querySelector(selector)).not.toBeNull();
    const number = screen.container.querySelector(selector)!.firstElementChild!.firstElementChild!;
    expect(number.textContent).toBe(String(count));
    expect(number.scrollWidth).toBeLessThanOrEqual(number.clientWidth);
  });
});
