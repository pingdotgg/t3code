import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const fonts = vi.hoisted(() => {
  const state = { installed: [{ family: "Alpha Sans" }] };
  (window as { queryLocalFonts?: unknown }).queryLocalFonts = async () => state.installed;
  return state;
});

const { discoverInstalledFonts, FontFamilyPicker } = await import("./FontFamilyPicker");

describe("FontFamilyPicker", () => {
  it("lists a font installed after the picker first loaded", async () => {
    await act(async () => discoverInstalledFonts());
    await using screen = await render(
      <FontFamilyPicker
        ariaLabel="Interface font family"
        defaultFamily="Inter"
        selectedFamily=""
        onSelect={() => {}}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Interface font family" });

    await trigger.click();
    await expect.element(screen.getByRole("option", { name: "Alpha Sans" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    fonts.installed = [...fonts.installed, { family: "Beta Sans" }];
    await trigger.click();
    await expect.element(screen.getByRole("option", { name: "Beta Sans" })).toBeVisible();
  });
});
