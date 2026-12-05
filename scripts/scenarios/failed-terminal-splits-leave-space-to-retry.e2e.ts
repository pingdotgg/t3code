/// <reference lib="dom" />
import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "A failed drawer split leaves no extra pane after a successful retry",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Terminal work", messages: ["Start"] });
    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          for (const request of [JSON.parse(data)].flat()) {
            if (request?._tag !== "Request" || request.tag !== "terminal.open") continue;
            const onReply = (event: MessageEvent) => {
              if (typeof event.data !== "string") return;
              const exit = [JSON.parse(event.data)]
                .flat()
                .find((message) => message?._tag === "Exit" && message.requestId === request.id);
              if (!exit) return;
              this.removeEventListener("message", onReply);
              const root = document.documentElement;
              const attribute = exit.exit._tag === "Success" ? "terminalOpened" : "terminalFailed";
              root.dataset[attribute] = String(Number(root.dataset[attribute] ?? 0) + 1);
            };
            this.addEventListener("message", onReply);
          }
        }
        return send.call(this, data);
      };
    });

    await t3.open(thread);
    const toggleDrawer = screen.getByRole("button", "Toggle terminal drawer");
    await toggleDrawer.waitFor({ timeout: 60_000 });
    await toggleDrawer.tap();
    const terminals = browser
      .locator('[data-terminal-owner="drawer"]')
      .getByRole("textbox", "Terminal input");
    await browser.locator('html[data-terminal-opened="1"]').waitFor();
    await terminals.first().waitFor();
    const split = screen.getByRole("button", /^Split Terminal Horizontally/).first();

    // Keep the original shell alive while its launch path is temporarily unavailable.
    const unavailable = `${project}-offline`;
    await runPromise(run("mv", [project, unavailable]));
    try {
      await split.tap();
      await browser.locator('html[data-terminal-failed="1"]').waitFor();
      await expect(terminals).toHaveCount(1);
    } finally {
      await runPromise(run("mv", [unavailable, project]));
    }
    await split.tap();
    await browser.locator('html[data-terminal-opened="2"]').waitFor();

    await app.screenshot("drawer-after-retrying-the-split");
    await expect(terminals).toHaveCount(2);
  },
);
