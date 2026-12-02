/// <reference lib="dom" />
import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Reopening the branch picker drops a branch deleted outside T3 Code",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("branch", "old-feature");

    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      const watched = new WeakSet<WebSocket>();
      const pending = new Map<string, "refs" | "status">();
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          for (const request of [JSON.parse(data)].flat()) {
            if (request?.tag === "vcs.listRefs" && request.payload?.refresh === true) {
              pending.set(String(request.id), "refs");
            }
            if (request?.tag === "vcs.refreshStatus" && request.payload?.localOnly === true) {
              pending.set(String(request.id), "status");
            }
          }
        }
        if (!watched.has(this)) {
          watched.add(this);
          this.addEventListener("message", (event) => {
            if (typeof event.data !== "string") return;
            const dataset = document.documentElement.dataset;
            for (const response of [JSON.parse(event.data)].flat()) {
              if (response?._tag !== "Exit" || response.exit?._tag !== "Success") continue;
              const requestId = String(response.requestId);
              const kind = pending.get(requestId);
              pending.delete(requestId);
              if (kind === "refs") {
                dataset.scenarioFreshRefs = "yes";
              }
              if (kind === "status") {
                dataset.scenarioStatusRefreshes = String(
                  Number(dataset.scenarioStatusRefreshes ?? 0) + 1,
                );
              }
            }
          });
        }
        return send.call(this, data);
      };
    });

    await t3.open("/");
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
