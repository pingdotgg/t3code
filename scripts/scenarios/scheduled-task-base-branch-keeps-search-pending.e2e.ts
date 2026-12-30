/// <reference lib="dom" />
import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

test(
  "The scheduled-task base picker waits for search results before reporting no refs",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo");
    const names = Array.from(
      { length: 110 },
      (_, index) => `feature-${String(index).padStart(3, "0")}`,
    );
    await runPromise(
      run(
        "sh",
        [
          "-c",
          'for name do printf "create refs/heads/%s HEAD\n" "$name"; done | git update-ref --stdin',
          "seed-branches",
          ...names,
          "feature-omega",
        ],
        { cwd: project },
      ),
    );

    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          const request = JSON.parse(data);
          if (request?.tag === "vcs.listRefs" && request.payload?.query === "feature-omega") {
            document.documentElement.dataset.branchSearch = "pending";
            document.addEventListener("release-branch-search", () => send.call(this, data), {
              once: true,
            });
            return;
          }
        }
        send.call(this, data);
      };
    });

    await dume.open("/settings/scheduled-tasks");
    const newTask = screen.getByRole("button", "New task");
    await newTask.waitFor({ timeout: 60_000 });
    await newTask.click();
    await screen.getByRole("combobox", "Base branch").tap();
    const search = browser.locator('input[placeholder="Search refs..."]');
    await screen.getByRole("option", "feature-000").waitFor();
    await search.fill("feature-omega");
    await browser.locator('html[data-branch-search="pending"]').waitFor({ state: "attached" });
    const matchingRef = screen.getByRole("option", "feature-omega");
    const emptyMessage = screen.getByText("No refs found.", { exact: true });
    const loadingMessage = screen.getByText("Loading refs...", { exact: true });
    try {
      await app.screenshot("pending-base-branch-search");
      await expect(emptyMessage).toBeHidden();
      await expect(loadingMessage).toBeVisible();
    } finally {
      await browser.evaluate(() => document.dispatchEvent(new Event("release-branch-search")));
      await matchingRef.waitFor();
    }
    await expect(loadingMessage).toBeHidden();
    await search.fill("feature-missing");
    await expect(emptyMessage).toBeVisible();
  },
);
