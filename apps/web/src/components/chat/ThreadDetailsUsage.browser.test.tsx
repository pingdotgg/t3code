import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { UsageRow } from "./ThreadDetailsUsage";

describe("UsageRow", () => {
  it("names the row with its details so browse mode reads them without focus", async () => {
    await using screen = await render(
      <UsageRow
        label="Weekly"
        fill={86}
        tone={null}
        value="86%"
        ariaValue="86% left"
        description={["On pace · 40% of the window left", "Resets in 2d 4h · 11/27 11:29 AM"]}
        tooltip="Weekly: 86% left"
        opensUsage
      />,
    );
    const row = screen.getByRole("link");
    await expect
      .element(row)
      .toHaveAccessibleName(
        "Weekly: 86% left. On pace · 40% of the window left. Resets in 2d 4h · 11/27 11:29 AM",
      );
    expect(row.element().hasAttribute("aria-describedby")).toBe(false);
  });
});
