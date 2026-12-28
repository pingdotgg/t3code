/// <reference lib="dom" />
import { expect } from "e2e";

import { environmentId, runPromise, test, WEB } from "./t3.ts";

test(
  "A pasted thread link with nested brackets becomes a clean chip",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const source = await t3.thread({
      project,
      title: "Release checklist",
      messages: ["Checklist"],
    });
    const target = await t3.thread({ project, title: "Release notes", messages: ["Notes"] });
    const environment = await runPromise(environmentId(app.baseUrl ?? ""));
    const href = `https://app.example.test/threads/${environment}/${encodeURIComponent(source.threadId)}`;
    await t3.open(target);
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
    }, `See [Release [draft]](${href})`);

    const composer = screen.getByRole("textbox");
    await composer.getByText("Release checklist", { exact: true }).waitFor();
    await app.screenshot("pasted-thread-link");
    await expect(composer).not.toContainText("[Release [draft]](");
    const text = await browser.evaluate(() => {
      const editor = document.querySelector('[data-testid="composer-editor"]')?.cloneNode(true);
      if (!(editor instanceof HTMLElement)) return null;
      const chip = editor.querySelector('[aria-label="Thread, Release checklist"]');
      if (!chip) return null;
      chip.replaceWith("Release checklist");
      return editor.textContent?.trim() ?? null;
    });
    expect(text).toBe("See Release checklist");
  },
);
