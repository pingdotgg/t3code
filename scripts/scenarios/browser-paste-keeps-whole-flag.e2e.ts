/// <reference lib="dom" />
// The DOM lib types the function this scenario runs in the page.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- one fixture page for the server's browser to load
import * as NodeHttp from "node:http";

import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

// A page-wide field that shows, and titles the tab with, how its text ends.
const PAGE = `<!doctype html>
<title>Paste page</title>
<body style="margin:0;height:100vh;font:48px sans-serif">
  <p id="end" style="margin:24px">Paste here</p>
  <textarea autofocus style="position:fixed;inset:0;opacity:0"
    oninput="document.title = document.getElementById('end').textContent = 'Ends in ' + this.value.slice(-2)"></textarea>
</body>`;

test(
  "A long paste into the Browser does not end in half a flag",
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
      const thread = await dume.thread({ project, title: "Paste check", messages: ["first"] });
      await dume.open(thread);

      await screen.getByRole("button", "Toggle right panel").tap();
      await screen.getByRole("button", "Browser B").tap();
      await screen
        .getByRole("textbox", "Search or enter URL")
        .fill(`http://127.0.0.1:${address.port}/`);
      await browser.keyboard.press("Enter");
      await expect(screen.getByText("Paste page")).toBeVisible();

      // The page draws on the canvas beside its input proxy.
      await browser.locator('canvas:has(~ textarea[aria-label="Browser page"])').tap();
      // The paste's 10,000-unit cap falls between the flag's two regional indicators.
      await browser.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", `${"a".repeat(9_998)}🇺🇸`);
        document
          .querySelector('textarea[aria-label="Browser page"]')
          ?.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
          );
        return null;
      });
      try {
        await expect(screen.getByText("Ends in aa")).toBeVisible();
      } finally {
        await app.screenshot("browser-paste-flag");
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
