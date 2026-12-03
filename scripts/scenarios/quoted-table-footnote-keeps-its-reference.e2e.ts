import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A quoted Markdown table links to a footnote elsewhere in the file",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const markdown = [
      "> | `left | Quoted reference[^note] | right` |",
      "> | --- | --- | --- |",
      "",
      "Background paragraph. ".repeat(900),
      "",
      "## Notes",
      "",
      "[^note]: Shared explanation.",
      "",
    ].join("\n");
    const project = await t3.project("documentation", { "release.md": markdown });
    const thread = await t3.thread({
      project,
      title: "Release notes",
      messages: ['See :codex-file-citation{path="release.md"}'],
    });
    await t3.open(thread);

    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^release\.md/).tap();
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByText("Quoted reference", { exact: false }).waitFor();
    await app.screenshot("quoted-table-footnote");
    const reference = browser.locator("blockquote table a[data-footnote-ref]");
    await expect(reference).toHaveCount(1);
    const noteInView = () =>
      browser.evaluate(() => {
        const notes = document.querySelectorAll("section[data-footnotes] li");
        const note = [...notes].find((item) => item.textContent?.includes("Shared explanation."));
        const rect = note?.getBoundingClientRect();
        return rect !== undefined && rect.top >= 0 && rect.bottom <= window.innerHeight;
      });
    await expect.poll(noteInView).toBe(false);
    const clicked = await browser.evaluate(() => {
      const anchor = document.querySelector<HTMLElement>("blockquote table a[data-footnote-ref]");
      anchor?.click();
      return anchor !== null;
    });
    expect(clicked).toBe(true);
    await expect.poll(noteInView).toBe(true);
  },
);
