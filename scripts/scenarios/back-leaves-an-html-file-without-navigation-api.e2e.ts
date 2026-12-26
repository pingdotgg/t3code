import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Back leaves an HTML file with followed links in a browser without the Navigation API",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      "first.html": '<!doctype html><h1>First page</h1><a href="second.html">Next page</a>',
      "second.html": '<!doctype html><h1>Second page</h1><a href="third.html">Last page</a>',
      "third.html": "<!doctype html><h1>Third page</h1>",
    });
    const previous = await t3.thread({ project, title: "Earlier work", messages: ["Start"] });
    await t3.thread({ project, title: "Report work", messages: ["Start"] });
    // Firefox ESR 140, a supported browser, has no window.navigation.
    await browser.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
    await t3.open(previous);
    await screen.getByRole("heading", "Earlier work").waitFor({ timeout: 30_000 });
    await screen.getByRole("button", /^Report work/).tap();
    await screen.getByRole("heading", "Report work").waitFor();

    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("first.html");
    // The list moves until the filter applies, and a tap before that opens nothing.
    await screen.getByRole("option", "README.md", { exact: false }).waitFor({ state: "detached" });
    await screen.getByRole("option", "first.html", { exact: false }).tap();
    const page = browser.frameLocator('iframe[title="first.html"]');
    await page.getByRole("link", { name: "Next page" }).click();
    await page.getByRole("heading", { name: "Second page" }).waitFor();
    await page.getByRole("link", { name: "Last page" }).click();
    await page.getByRole("heading", { name: "Third page" }).waitFor();

    await screen.getByRole("textbox", /^Message/).tap();
    await browser.keyboard.press("Control+[");
    try {
      await expect
        .poll(() => browser.evaluate(() => decodeURIComponent(location.pathname)))
        .toContain(previous.threadId);
    } finally {
      await app.screenshot("after-back");
    }
  },
);
