import interUrl from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";

describe("FontFamilyPicker", () => {
  it("lists a font the OS reports after the browser took its font snapshot", async () => {
    // queryLocalFonts() answers from the snapshot of its first call for the life of the browser.
    using _fonts = stubGlobal("queryLocalFonts", async () => [{ family: "Alpha Sans" }]);
    let system = ["Alpha Sans"];
    using _bridge = stubGlobal("desktopBridge", { listSystemFontFamilies: async () => system });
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

    const installed = await new FontFace("Beta Sans", `url(${interUrl})`).load();
    document.fonts.add(installed);
    try {
      system = ["Alpha Sans", "Beta Sans", "Gamma Not Drawable"];
      await trigger.click();
      await expect.element(screen.getByRole("option", { name: "Beta Sans" })).toBeVisible();
      await expect.element(screen.getByRole("option", { name: "Alpha Sans" })).toBeVisible();
      await expect
        .element(screen.getByRole("option", { name: "Gamma Not Drawable" }))
        .not.toBeInTheDocument();
    } finally {
      document.fonts.delete(installed);
    }
  });

  it("lists a font the browser reports on a later read, without the desktop app", async () => {
    let local = ["Delta Serif"];
    using _fonts = stubGlobal("queryLocalFonts", async () => local.map((family) => ({ family })));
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
    await expect.element(screen.getByRole("option", { name: "Delta Serif" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    local = ["Delta Serif", "Epsilon Serif"];
    await trigger.click();
    await expect.element(screen.getByRole("option", { name: "Epsilon Serif" })).toBeVisible();
  });
});
