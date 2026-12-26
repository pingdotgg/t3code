import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Language changes update the same terminal input during and after setup",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Terminal work", messages: ["Start"] });
    await t3.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap();
    await screen.getByRole("option", "System default", { exact: true }).tap();
    await screen.getByRole("listbox").waitFor({ state: "hidden" });
    await t3.open(thread);

    // Settings replaces the thread, so the language has to change under the open terminal instead.
    const setBrowserLanguage = (language: string) =>
      browser.evaluate((language) => {
        Object.defineProperty(navigator, "languages", {
          configurable: true,
          value: [language],
        });
        window.dispatchEvent(new Event("languagechange"));
        return null;
      }, language);

    await browser.evaluate(() => {
      const load = FontFace.prototype.load;
      const ready = new Promise<void>((resolve) => {
        window.addEventListener("release-terminal-font", () => resolve(), { once: true });
      });
      FontFace.prototype.load = function () {
        return this.family.includes("Symbols Nerd Font Mono")
          ? ready.then(() => load.call(this))
          : load.call(this);
      };
      return null;
    });

    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const input = browser.locator(".t3-ghostty-input:not([data-workspace-focus-default])");
    await expect(input).toHaveAttribute("aria-label", "Terminal input");
    await browser.evaluate(() => {
      document.querySelector(".t3-ghostty-input")!.setAttribute("data-original-terminal", "");
      return null;
    });

    await setBrowserLanguage("ja");

    const originalInput = browser.locator(
      ".t3-ghostty-input[data-original-terminal]:not([data-workspace-focus-default])",
    );
    try {
      await expect(originalInput).toHaveAttribute("aria-label", "ターミナルの入力");
    } finally {
      await app.screenshot("pending-terminal-input-after-language-change");
    }
    await browser.evaluate(() => window.dispatchEvent(new Event("release-terminal-font")));

    const readyInput = browser.locator(
      ".t3-ghostty-input[data-original-terminal][data-workspace-focus-default]",
    );
    await expect(readyInput).toHaveAttribute("aria-label", "ターミナルの入力");
    await setBrowserLanguage("en");
    await expect(readyInput).toHaveAttribute("aria-label", "Terminal input");
  },
);
