// oxlint-disable-next-line effecttsgo/node-builtin-import -- one fixture page for the server's browser to load
import * as NodeHttp from "node:http";

import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

// Each click opens an alert whose 4,000-character cap falls inside the emoji, then the flag.
const PAGE = `<!doctype html>
<title>Dialog page</title>
<body style="margin:0;height:100vh"
  onpointerdown="setTimeout(function () {
    var flag = window.shown; window.shown = true;
    alert(flag ? 'Flag row?' + ' '.repeat(3989) + '🇺🇸' : 'Delete row?' + ' '.repeat(3988) + '😀');
  })">
  Click for a dialog
</body>`;

test(
  "A long Browser dialog message does not end in a broken character",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const server = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("No page port.");
      const project = await dume.project("demo");
      const thread = await dume.thread({ project, title: "Dialog check", messages: ["first"] });
      await dume.open(thread);

      await screen.getByRole("button", "Toggle right panel").tap();
      await screen.getByRole("button", "Browser B").tap();
      await screen
        .getByRole("textbox", "Search or enter URL")
        .fill(`http://127.0.0.1:${address.port}/`);
      await browser.keyboard.press("Enter");
      await expect(screen.getByText("Dialog page")).toBeVisible();

      // The page draws on the canvas beside its input proxy.
      await browser.locator('canvas:has(~ textarea[aria-label="Browser page"])').tap();
      await screen
        .getByRole("dialog", "Browser dialog")
        .getByText(/^Delete row\?/)
        .waitFor();
      try {
        // Half an emoji stays a lone surrogate in the DOM, which a text match reads past.
        const message = await browser.evaluate(
          () => document.querySelector('[aria-label="Browser dialog"] p')?.textContent ?? "",
        );
        expect(message.startsWith("Delete row?") && message.isWellFormed()).toBe(true);
      } finally {
        await app.screenshot("browser-dialog");
      }

      await screen.getByRole("button", "Dismiss").tap();
      await browser.locator('canvas:has(~ textarea[aria-label="Browser page"])').tap();
      await screen
        .getByRole("dialog", "Browser dialog")
        .getByText(/^Flag row\?/)
        .waitFor();
      try {
        const message = await browser.evaluate(
          () => document.querySelector('[aria-label="Browser dialog"] p')?.textContent ?? "",
        );
        expect(message.trimEnd()).toBe("Flag row?");
      } finally {
        await app.screenshot("browser-dialog-flag");
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
