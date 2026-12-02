import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";

describe("FontFamilyPicker", () => {
  it("lists a font installed after access was granted when the picker opens again", async () => {
    let installed = ["Alpha Sans"];
    using _fonts = stubGlobal("queryLocalFonts", async () =>
      installed.map((family) => ({ family })),
    );
    // The picker module checks for queryLocalFonts when it loads.
    const { discoverInstalledFonts, FontFamilyPicker } = await import("./FontFamilyPicker");
    discoverInstalledFonts();
    await using screen = await render(
      <FontFamilyPicker
        ariaLabel="Interface font family"
        defaultFamily="System"
        selectedFamily=""
        onSelect={() => {}}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Interface font family" });

    await trigger.click();
    await expect.element(screen.getByRole("option", { name: "Alpha Sans" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    installed = ["Alpha Sans", "Beta Mono"];
    await trigger.click();
    await expect.element(screen.getByRole("option", { name: "Beta Mono" })).toBeVisible();
  });
});
