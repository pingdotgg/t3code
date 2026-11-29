/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const themeJson = (name: string) =>
  JSON.stringify({
    version: 1,
    name,
    appearance: "light",
    colors: { canvas: "#f4f1ff", accent: "#6d5ae6" },
  });

test(
  "Keeping a pasted theme copy names it after the pasted theme",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/appearance");
    const openImport = screen.getByRole("button", "Add theme", { exact: true });
    const dialog = screen.getByRole("dialog", "Add a theme");
    const editor = dialog.getByRole("textbox", "Theme JSON");
    const submit = dialog.getByRole("button", "Add theme", { exact: true });
    const pasted = themeJson("Nyx");

    await openImport.tap();
    await editor.fill(pasted);
    await submit.tap();
    await screen.getByRole("button", "Use Nyx theme", { exact: true }).waitFor();

    await openImport.tap();
    await browser.evaluate((json) => {
      const target = document.querySelector('input[type="file"]')?.parentElement;
      if (!target) throw new Error("No theme file drop target");
      const files = new DataTransfer();
      files.items.add(new File([json], "Unrelated Draft.json", { type: "application/json" }));
      target.dispatchEvent(
        new DragEvent("drop", { dataTransfer: files, bubbles: true, cancelable: true }),
      );
      return null;
    }, themeJson("Unrelated Draft"));
    await dialog.getByText("Unrelated Draft.json", { exact: true }).waitFor();
    await editor.fill(pasted);
    await submit.tap();
    await dialog.getByRole("button", "Keep both").tap();

    await app.screenshot("theme-library-after-keeping-pasted-copy");
    await expect(screen.getByRole("button", "Use Nyx (1) theme", { exact: true })).toBeVisible();
  },
);
