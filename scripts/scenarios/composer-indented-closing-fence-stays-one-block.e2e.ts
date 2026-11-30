/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const BLOCK = "```markdown\nExample:\n  ```ts\n  const x = 1;\n  ```\nAfter inner block\n```";

test(
  "A sent code block holding an indented closing fence stays one block",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Indented fence", messages: ["first"] });
    await t3.open(thread);
    await screen.getByRole("textbox").tap();

    await browser.evaluate((text) => {
      const editor = document.activeElement;
      if (!(editor instanceof HTMLElement) || !editor.isContentEditable) {
        throw new Error("The composer is not focused");
      }
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      editor.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
      return null;
    }, BLOCK);
    const draft = await browser.evaluate(() =>
      [...document.querySelectorAll('[data-testid="composer-editor"] pre code')].map(
        (code) => code.textContent,
      ),
    );
    expect(draft).toEqual(["Example:\n  ```ts\n  const x = 1;\n  ```\nAfter inner block"]);

    await screen.getByRole("button", "Submit message").tap();
    await screen.getByText("second fixture turn complete").waitFor();
    await app.screenshot("sent-indented-fence");

    const blocks = await browser.evaluate(() => {
      const message = [...document.querySelectorAll("[data-user-message-body]")].find((body) =>
        body.textContent?.includes("Example:"),
      );
      if (!message) throw new Error("The sent message is missing");
      return [...message.querySelectorAll("pre")].map((pre) => pre.textContent ?? "");
    });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("After inner block");
  },
);
