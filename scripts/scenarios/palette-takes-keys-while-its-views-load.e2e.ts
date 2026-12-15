/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "The command palette takes typing, Backspace and IME input while its views load",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Current work", messages: ["Start"] });
    let releaseViews = () => {};
    const viewsHeld = new Promise<void>((resolve) => {
      releaseViews = resolve;
    });
    await browser.route(/\/CommandPalette(?:\.tsx|-[\w-]+\.js)(?:\?|$)/, async (route) => {
      await viewsHeld;
      await route.continue();
    });

    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor();
    const palette = screen.getByRole("dialog", "Command palette");
    const input = palette.getByRole("combobox");
    const loading = palette.getByRole("status", "Loading");

    await browser.keyboard.press("ControlOrMeta+Alt+a");
    await expect(input).toHaveAttribute("placeholder", "Search...");
    await browser.keyboard.press("Backspace");
    await expect(input).toHaveAttribute("placeholder", /commands/);
    await browser.keyboard.press("Escape");
    await expect(palette).toBeHidden();

    await browser.keyboard.press("ControlOrMeta+Alt+a");
    await expect(input).toHaveAttribute("placeholder", "Search...");
    await browser.keyboard.type("dark");
    await expect(input).toHaveValue("dark");
    await app.screenshot("typed-while-loading");

    const compose = (type: "compositionstart" | "compositionend") =>
      browser.evaluate(
        (event) =>
          document
            .querySelector('[data-command-palette] input[role="combobox"]')
            ?.dispatchEvent(new CompositionEvent(event, { bubbles: true })) ?? false,
        type,
      );
    expect(await compose("compositionstart")).toBe(true);
    const viewsLoaded = browser.waitForResponse(/\/CommandPalette(?:\.tsx|-[\w-]+\.js)(?:\?|$)/);
    releaseViews();
    // The same module the palette asked for, so it has run before the next assertion.
    await browser.evaluate(
      (url) => import(url).then(() => null),
      new URL((await viewsLoaded).url).pathname,
    );
    await expect(loading).toBeVisible();

    await compose("compositionend");
    await expect(loading).toBeHidden();
    await expect(input).toHaveValue("dark");
    await expect(input).toBeFocused();
    await app.screenshot("views-loaded");
  },
);
