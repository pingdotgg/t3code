import { expect } from "e2e";

import { test, WEB } from "./l3.ts";

test(
  "A footnote only links back to references rendered in the Markdown preview",
  WEB,
  async ({ l3, app, screen, browser }) => {
    const markdown =
      "Background. ".repeat(11_000) +
      "[^note]\n\nVisible reference[^note].\n\n[^note]: Shared explanation.\n";
    const project = await l3.project("documentation", { "release.md": markdown });
    const thread = await l3.thread({
      project,
      title: "Release notes",
      messages: ['See :codex-file-citation{path="release.md"}'],
    });
    await l3.open(thread);

    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^release\.md/).tap();
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByText("Shared explanation.", { exact: false }).waitFor();
    await app.screenshot("footnote-backlinks");
    await expect(browser.locator("section[data-footnotes] a[data-footnote-backref]")).toHaveCount(
      1,
    );
  },
);
