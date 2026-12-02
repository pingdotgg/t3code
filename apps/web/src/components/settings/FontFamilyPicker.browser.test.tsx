import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { discoverInstalledFonts, FontFamilyPicker } from "./FontFamilyPicker";

// Installed before FontFamilyPicker reads it at import.
const installed = vi.hoisted(() => {
  const fonts = { families: ["Scenario Sans"] };
  Object.defineProperty(window, "queryLocalFonts", {
    configurable: true,
    value: async () => fonts.families.map((family) => ({ family })),
  });
  return fonts;
});

async function openPicker() {
  discoverInstalledFonts();
  const screen = await render(
    <FontFamilyPicker
      ariaLabel="Interface font family"
      defaultFamily="system-ui"
      selectedFamily=""
      onSelect={() => {}}
    />,
  );
  await screen.getByRole("combobox", { name: "Interface font family" }).click();
  return screen;
}

describe("FontFamilyPicker", () => {
  it("lists a font installed after the picker was first opened", async () => {
    {
      await using screen = await openPicker();
      await expect.element(screen.getByRole("option", { name: "Scenario Sans" })).toBeVisible();
    }

    installed.families = ["Fresh Install Sans", "Scenario Sans"];

    await using screen = await openPicker();
    await expect.element(screen.getByRole("option", { name: "Fresh Install Sans" })).toBeVisible();
  });
});
