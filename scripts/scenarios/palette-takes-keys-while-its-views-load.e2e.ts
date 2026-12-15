/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "The command palette takes typing, navigation, shortcuts and IME input while its views load",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Current work", messages: ["Start"] });
    const views = /\/CommandPalette(?:\.tsx|-[\w-]+\.js)(?:\?|$)/;
    let releaseViews = () => {};
    let viewsHeld = Promise.resolve();
    const holdViews = () => {
      viewsHeld = new Promise<void>((resolve) => {
        releaseViews = resolve;
      });
    };
    await browser.route(views, async (route) => {
      await viewsHeld;
      await route.continue();
    });
    // The same module the palette asked for, so it has run before the next assertion.
    const loadViews = async () => {
      const loaded = browser.waitForResponse(views);
      releaseViews();
      await browser.evaluate(
        (url) => import(url).then(() => null),
        new URL((await loaded).url).pathname,
      );
    };
    const themeId = () => browser.evaluate(() => document.documentElement.dataset.themeId ?? null);
    const palette = screen.getByRole("dialog", "Command palette");
    const input = palette.getByRole("combobox");
    const loading = palette.getByRole("status", "Loading");

    holdViews();
    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor();

    await browser.keyboard.press("ControlOrMeta+Alt+a");
    await expect(input).toHaveAttribute("placeholder", "Search...");
    await browser.keyboard.press("Backspace");
    await expect(input).toHaveAttribute("placeholder", /commands/);
    await browser.keyboard.press("Escape");
    await expect(palette).toBeHidden();

    await browser.keyboard.press("ControlOrMeta+Alt+a");
    await expect(input).toHaveAttribute("placeholder", "Search...");
    await browser.keyboard.type("Grove");
    await expect(input).toHaveValue("Grove");
    await browser.keyboard.press("Enter");
    await expect(loading).toBeVisible();
    expect(await themeId()).not.toBe("grove");
    await app.screenshot("entered-while-loading");
    await browser.evaluate(() => {
      const counted = window as unknown as { groveApplied: number };
      counted.groveApplied = 0;
      new MutationObserver(() => {
        if (document.documentElement.dataset.themeId === "grove") counted.groveApplied += 1;
      }).observe(document.documentElement, { attributeFilter: ["data-theme-id"] });
      return null;
    });
    await loadViews();
    await expect(palette).toBeHidden();
    await expect.poll(themeId).toBe("grove");
    expect(
      await browser.evaluate(() => (window as unknown as { groveApplied: number }).groveApplied),
    ).toBe(1);
    await app.screenshot("entered-theme-applied");

    // What two steps down the theme list selects once the views are there.
    const pickSecondTheme = async () => {
      await browser.keyboard.press("ControlOrMeta+Alt+a");
      await expect(input).toHaveAttribute("placeholder", "Search...");
      await browser.keyboard.press("ArrowDown");
      await browser.keyboard.press("ArrowDown");
      await browser.keyboard.press("Enter");
    };
    await pickSecondTheme();
    await expect(palette).toBeHidden();
    await expect.poll(themeId).not.toBe("grove");
    const secondTheme = await themeId();
    await browser.keyboard.press("ControlOrMeta+Alt+a");
    await browser.keyboard.type("Grove");
    await palette.getByRole("option", "Grove").waitFor();
    await browser.keyboard.press("Enter");
    await expect.poll(themeId).toBe("grove");

    holdViews();
    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor();
    await pickSecondTheme();
    await expect(loading).toBeVisible();
    expect(await themeId()).toBe("grove");
    await loadViews();
    await expect(palette).toBeHidden();
    await expect.poll(themeId).toBe(secondTheme);

    holdViews();
    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor();
    await browser.keyboard.press("ControlOrMeta+k");
    await expect(loading).toBeVisible();
    await browser.keyboard.press("ControlOrMeta+f");
    await loadViews();
    await expect(palette).toBeHidden();
    await expect(screen.getByRole("searchbox", "Find in thread")).toBeVisible();
    await app.screenshot("find-opened-after-load");

    holdViews();
    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor();
    await browser.keyboard.press("ControlOrMeta+Alt+a");
    await browser.keyboard.type("Grove");
    await expect(input).toHaveValue("Grove");
    await browser.keyboard.press("ControlOrMeta+a");

    const compose = (type: "compositionstart" | "compositionend") =>
      browser.evaluate(
        (event) =>
          document
            .querySelector('[data-command-palette] input[role="combobox"]')
            ?.dispatchEvent(new CompositionEvent(event, { bubbles: true })) ?? false,
        type,
      );
    expect(await compose("compositionstart")).toBe(true);
    await loadViews();
    await expect(loading).toBeVisible();

    await compose("compositionend");
    await expect(loading).toBeHidden();
    await expect(input).toHaveValue("Grove");
    await expect(input).toBeFocused();
    await browser.keyboard.type("Ocean");
    await expect(input).toHaveValue("Ocean");
    await app.screenshot("views-loaded");
  },
);
