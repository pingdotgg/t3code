import { expect } from "e2e";

import { DUME_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "Enter on a queued edit left with only its reply keeps the edit open",
  WEB,
  async ({ dume, app, screen, browser }) => {
    const project = await dume.project("demo");
    // The replay agent lists its recordings a moment after the server starts.
    await dume.open();
    const modelPicker = browser.locator("[data-chat-provider-model-picker-label]").first();
    await modelPicker.tap();
    await expect(screen.getByRole("option", "Multi turn", { exact: false })).toBeVisible();
    await browser.keyboard.press("Escape");
    const thread = await dume.thread({
      project,
      title: "Reply in the queue",
      messages: ["Explain the plan"],
    });
    await dume.open(thread);
    // The long stream recording keeps its turn running, so the next message can queue.
    await modelPicker.tap();
    await browser.keyboard.type("Long stream");
    await browser.keyboard.press("Enter");
    await browser.keyboard.press("Escape");
    const composer = screen.getByRole("textbox");
    await composer.pressSequentially("Keep going");
    await composer.press("Enter");

    await screen.getByRole("button", "Reply to this response").first().tap();
    await composer.pressSequentially("Please check the tests");
    // Cmd+Enter queues behind a running turn when Steer is the default.
    await composer.press("ControlOrMeta+Enter");
    await screen.getByRole("button", "Edit queued message").tap();
    await composer.press("ControlOrMeta+a");
    await composer.press("Backspace");
    const update = screen.getByRole("button", "Update queued message", { exact: false });
    await expect(update).toBeDisabled();
    await composer.press("Enter");
    await composer.press("ControlOrMeta+Enter");

    // A CLI round trip outlasts the save Enter would send, so the app has settled when it returns.
    await runPromise(makeState(DUME_HOME).cli(["thread", "show", thread.threadId]));
    await app.screenshot("after-enter");
    await expect(screen.getByText("Replying to", { exact: false })).toBeVisible();
    await expect(update).toBeVisible();
    await expect(screen.getByText("Please check the tests", { exact: false })).toBeVisible();
  },
);
