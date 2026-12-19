/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const PROMPT = "Use model:devReplay/showcase, then ask (model:devReplay/multi-turn). Next";

test(
  "Model references followed by punctuation become composer chips",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Model mentions", messages: ["first"] });
    await t3.open(thread);
    await screen.getByRole("textbox").tap();

    await browser.evaluate((plain) => {
      const editor = document.activeElement;
      if (!(editor instanceof HTMLElement) || !editor.isContentEditable) {
        throw new Error("The composer is not focused");
      }
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", plain);
      editor.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
      return null;
    }, PROMPT);
    await app.screenshot("pasted-punctuated-model-mentions");

    const chips = await browser.evaluate(() =>
      [...document.querySelectorAll("[data-testid=composer-editor] .node-composer-model")].map(
        (chip) =>
          chip.querySelector("[data-markdown-copy]")?.getAttribute("data-markdown-copy") ?? null,
      ),
    );
    expect(chips).toEqual(["model:devReplay/showcase", "model:devReplay/multi-turn"]);
  },
);
