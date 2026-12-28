/// <reference lib="dom" />
import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Scroll to end shows above the end of a thread opened from a message search result",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const other = await t3.thread({ project, title: "Other notes", messages: ["Start"] });
    const target = await t3.thread({ project, title: "Release notes", messages: ["Start"] });
    await browser.setViewport({ width: 1280, height: 600 });
    await t3.open(target);
    // Search reads what the user wrote; messages the CLI sends count as an agent's.
    const composer = screen.getByRole("textbox", "Message Release notes", { exact: true });
    await composer.pressSequentially("Remember the zanzibar rollout");
    await composer.press("Enter");
    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    const { cli } = makeState(T3_HOME);
    for (let index = 1; index <= 7; index++) {
      await runPromise(cli(["thread", "send", target.threadId, `Later note ${index}`, "--wait"]));
    }

    await t3.open(other);
    await screen.getByRole("textbox", "Message Other notes", { exact: true }).waitFor();
    await screen.getByRole("combobox", "Search threads").fill("zanzibar");
    const results = screen.getByRole("listbox", "Thread search results");
    await expect(results).toContainText("zanzibar rollout");
    await results.getByText("zanzibar", { exact: false }).first().click();
    await composer.waitFor();
    await expect(screen.getByRole("searchbox", "Find in thread")).toBeVisible();
    await expect
      .poll(() =>
        browser.evaluate(() => {
          const element = document.querySelector(".messages-timeline-scroll")!;
          return element.scrollHeight - element.clientHeight - element.scrollTop;
        }),
      )
      .toBeGreaterThan(300);

    try {
      await expect(screen.getByRole("button", /^Scroll to end/)).toBeVisible();
    } finally {
      await app.screenshot("opened-from-search-result");
    }
  },
);
