import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "The first palette load keeps submenu navigation, typing and selection",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Palette", messages: ["Start"] });
    const chunk = Promise.withResolvers<void>();
    await browser.route(/\/CommandPalette\.tsx(?:\?|$)/, async (route) => {
      await chunk.promise;
      await route.continue();
    });

    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor({ timeout: 30_000 });
    const input = screen.getByTestId("command-palette").getByRole("combobox");
    try {
      await browser.keyboard.press("ControlOrMeta+p");
      await browser.keyboard.type("src");
      await expect(input).toHaveValue("src");
      await expect(input).toHaveAttribute("dir", "ltr");
      await expect(
        screen.getByTestId("command-palette").getByRole("status", "Loading"),
      ).toBeVisible();
      await browser.keyboard.press("Escape");
      await expect(input).toHaveValue("");
      await browser.keyboard.press("Escape");
      await input.waitFor({ state: "hidden" });

      await browser.keyboard.press("ControlOrMeta+Alt+a");
      await browser.keyboard.type("dark");
      await expect(input).toHaveValue("dark");
      await browser.keyboard.press("Escape");
      await expect(input).toHaveValue("");
      await browser.keyboard.type("abcd");
      await browser.keyboard.press("ArrowLeft");
      await browser.keyboard.press("Shift+ArrowLeft");
      await browser.keyboard.press("Shift+ArrowLeft");
      await app.screenshot("selection-while-loading");
    } finally {
      chunk.resolve();
    }

    // Only the loaded root input has a placeholder. Escape must not reopen the theme picker.
    await browser.locator("[data-command-palette] input[placeholder]").waitFor();
    await browser.keyboard.type("X");
    await expect(input).toHaveValue("aXd");
    await browser.keyboard.press("Escape");
    await expect(input).toBeHidden();
  },
);
