import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { UsageRow } from "./ThreadDetailsUsage";

describe("UsageRow", () => {
  // NVDA browse mode reads a link's name but not its aria-describedby description.
  it("names the row with its pace and reset time so browse mode reads them", async () => {
    await using screen = await render(
      <UsageRow
        label="Weekly"
        fill={86}
        tone={null}
        value="86%"
        ariaValue="86% left"
        description={["Ahead of pace · 40% of the window left", "Resets in 2d 4h · 11/27 11:29 AM"]}
        tooltip="Weekly: 86% left"
        opensUsage
      />,
    );
    const row = screen.getByRole("link");
    await expect.element(row).toHaveAccessibleName(/Ahead of pace · 40% of the window left/);
    await expect.element(row).toHaveAccessibleName(/Resets in 2d 4h · 11\/27 11:29 AM/);
  });
});
