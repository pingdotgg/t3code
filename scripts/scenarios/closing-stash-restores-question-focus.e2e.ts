/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Escape from the stash returns focus to the timeline during a choice-only question",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    await t3.open();

    const composer = screen.getByRole("textbox");
    await composer.fill("Save for later");
    await composer.press("ControlOrMeta+s");

    const modelPicker = browser.locator("[data-chat-provider-model-picker-label]").first();
    await modelPicker.tap();
    await screen.getByRole("option", /^Question , Replay/).tap();
    await composer.fill("Ask a question");
    await composer.press("Enter");
    await screen.getByRole("button", /Strict schemas/).waitFor();
    const timeline = browser.locator(".messages-timeline-scroll");
    await timeline.press("ControlOrMeta+s");
    const drawer = browser.locator('[data-composer-stash-drawer="true"]:focus');
    await drawer.waitFor();
    await browser.keyboard.press("Escape");
    await screen.getByRole("button", "Close stash").waitFor({ state: "hidden" });
    await app.screenshot("question-after-closing-stash");

    const focusedArea = await browser.evaluate(
      () =>
        document.activeElement
          ?.closest("[data-workspace-area]")
          ?.getAttribute("data-workspace-area") ??
        document.activeElement?.tagName ??
        null,
    );
    expect(focusedArea).toBe("conversation");

    await timeline.press("ControlOrMeta+s");
    await drawer.waitFor();
    await browser.keyboard.press("ControlOrMeta+s");
    await screen.getByRole("button", "Close stash").waitFor({ state: "hidden" });
    expect(await browser.locator(".messages-timeline-scroll:focus").count()).toBe(1);
  },
);
