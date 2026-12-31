/// <reference lib="dom" />
import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

test(
  "Reopening the branch picker drops a branch deleted outside Dum-E",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("branch", "old-feature");

    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      const watched = new WeakSet<WebSocket>();
      const refreshRequests = new Set<string>();
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          for (const request of [JSON.parse(data)].flat()) {
            if (request?.tag === "vcs.listRefs" && request.payload?.refresh === true) {
              refreshRequests.add(String(request.id));
            }
          }
        }
        if (!watched.has(this)) {
          watched.add(this);
          this.addEventListener("message", (event) => {
            if (typeof event.data !== "string") return;
            for (const response of [JSON.parse(event.data)].flat()) {
              if (
                response?._tag === "Exit" &&
                response.exit?._tag === "Success" &&
                refreshRequests.delete(String(response.requestId))
              ) {
                document.documentElement.dataset.scenarioFreshRefs = "yes";
              }
            }
          });
        }
        return send.call(this, data);
      };
    });

    await dume.open("/");
    const picker = browser
      .locator('[data-slot="combobox-trigger"][aria-label="Branch: main"]:visible')
      .first();
    const oldBranch = screen.getByRole("option", /^old-feature\b/);
    await picker.click();
    await oldBranch.waitFor();
    await browser.locator('html[data-scenario-fresh-refs="yes"]').waitFor({ state: "attached" });
    await browser.keyboard.press("Escape");

    await git("branch", "-d", "old-feature");
    await browser.evaluate(() => {
      delete document.documentElement.dataset.scenarioFreshRefs;
      return null;
    });
    await picker.click();
    await browser.locator('html[data-scenario-fresh-refs="yes"]').waitFor({ state: "attached" });
    await app.screenshot("branch-picker-after-deletion");
    await expect(oldBranch).toHaveCount(0);
  },
);
