import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FontFamilyPicker } from "./FontFamilyPicker";

describe("FontFamilyPicker", () => {
  it("keeps the default row when the search matches its family or label", async () => {
    await using screen = await render(
      <FontFamilyPicker
        ariaLabel="Interface font family"
        defaultFamily="Inter Variable"
        selectedFamily=""
        onSelect={() => {}}
      />,
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Interface font family" }));
    const search = screen.getByPlaceholder("Search fonts…");
    const defaultRow = screen.getByRole("option", { name: /Inter Variable/ });

    await search.fill("inter v");
    await expect.element(defaultRow).toBeInTheDocument();

    await search.fill("DEFAULT");
    await expect.element(defaultRow).toBeInTheDocument();

    await search.fill("no such font");
    await expect.element(defaultRow).not.toBeInTheDocument();
    await expect.element(screen.getByText("No fonts found.")).toBeInTheDocument();
  });
});
