/// <reference lib="dom" />
import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, test, WEB } from "./dume.ts";

test(
  "Disconnecting an offline server keeps a thread opened on another server",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const localProject = await dume.project("Local project");
    const local = await dume.thread({
      project: localProject,
      title: "Local work",
      messages: ["Resume my notes"],
    });
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      const second = makeState(SECOND_HOME);
      const project = await second.state.project("Remote project");
      const remote = await second.state.thread({
        project,
        title: "Remote work",
        messages: ["First remote note"],
      });
      await browser.addInitScript(() => {
        const transaction = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (...args) {
          const result = transaction.apply(this, args);
          if (
            args[0] === "catalog" &&
            args[1] === "readwrite" &&
            document.documentElement.hasAttribute("data-hold-catalog")
          ) {
            document.documentElement.removeAttribute("data-hold-catalog");
            result.addEventListener("complete", (event) => {
              if (!event.isTrusted) return;
              event.stopImmediatePropagation();
              document.documentElement.setAttribute("data-catalog-committed", "");
              document.addEventListener(
                "release-catalog",
                () => result.dispatchEvent(new Event("complete")),
                { once: true },
              );
            });
          }
          return result;
        };
      });

      await dume.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await dialog.waitFor({ state: "hidden" });
      await screen
        .getByRole("dialog", "Settings", { exact: true })
        .getByRole("button", "Close", { exact: true })
        .tap();
      const row = (thread: { threadId: string }) =>
        browser.locator(`[data-sidebar-row$=":${thread.threadId}"]`);
      await row(remote).tap();
      await screen.getByRole("button", "Thread actions for Remote work").waitFor();
      await screen.getByText("first fixture turn complete", { exact: false }).waitFor();
      await server.stop();

      const disconnect = screen.getByRole("button", "Disconnect server", { exact: true });
      await disconnect.waitFor({ timeout: 45_000 });
      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-hold-catalog", "");
        return null;
      });
      await disconnect.tap();
      await browser.locator("html[data-catalog-committed]").waitFor({ state: "attached" });
      await row(local).tap();
      const current = screen.getByRole("button", "Thread actions for Local work");
      await current.waitFor();
      await browser.evaluate(() => {
        document.dispatchEvent(new Event("release-catalog"));
        return null;
      });
      await row(remote).waitFor({ state: "hidden" });
      await app.screenshot("local-thread-after-disconnection");
      expect(await current.isVisible()).toBe(true);
    } finally {
      await server.stop();
    }
  },
);
